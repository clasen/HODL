import BaseNetwork from './BaseNetwork.js';
import * as bitcoin from 'bitcoinjs-lib';
import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import * as ecc from '@bitcoinerlab/secp256k1';
import { BIP32Factory } from 'bip32';
import { ECPairFactory } from 'ecpair';
import { formatUnits, parseDecimalToUnits } from '../../amounts.js';
import { request } from '../../request.js';
import type {
    AssetBalance,
    ChainTransfer,
    TransferScan,
    NetworkConfig,
    PreparedTransfer,
    SignedTransaction,
    TransactionStatus,
    TransferOptions,
    TransferEstimate,
    WalletAccount
} from '../types.js';

const bip32 = BIP32Factory(ecc);
const ECPair = ECPairFactory(ecc);
bitcoin.initEccLib(ecc);

type BitcoinUtxo = { txid: string; vout: number; value: number };
type BitcoinBroadcastResult = { transactionHash: string };
type BitcoinTransactionStatus = { confirmed: boolean };
type EsploraOutput = { scriptpubkey: string; scriptpubkey_address?: string; value: number };
type EsploraTransaction = {
    txid: string;
    vin: Array<{ is_coinbase: boolean; prevout: EsploraOutput | null }>;
    vout: EsploraOutput[];
    status: { confirmed: boolean; block_time?: number };
};
/** Esplora lists confirmed transactions in pages of this size. */
const ESPLORA_PAGE = 25;
type BitcoinAddressStats = {
    chain_stats: {
        funded_txo_sum: number;
        spent_txo_sum: number;
    };
    mempool_stats: {
        funded_txo_sum: number;
        spent_txo_sum: number;
    };
};
type BitcoinKeyPair = {
    publicKey: Buffer | Uint8Array;
    toWIF(): string;
};

export default class BitcoinNetwork extends BaseNetwork {
    private network: bitcoin.Network;
    private url: string;

    constructor(config: NetworkConfig) {
        super(config);
        const networkName = config.network || 'bitcoin';
        this.network = networkName === 'testnet' ? bitcoin.networks.testnet : bitcoin.networks.bitcoin;
        this.url = config.url;
    }

    validateAddress(address: string): boolean {
        try {
            bitcoin.address.toOutputScript(address, this.network);
            return true;
        } catch {
            return false;
        }
    }

    async getBalance(address: string): Promise<string> {
        return (await this.getAssetBalance(address, this.config.nativeToken)).amount;
    }

    async getAssetBalance(address: string, asset: string): Promise<AssetBalance> {
        if (asset.toUpperCase() !== this.config.nativeToken) {
            throw new Error(`Token ${asset} not supported on Bitcoin network`);
        }
        if (!this.validateAddress(address)) {
            throw new Error('Invalid Bitcoin address.');
        }

        try {
            const data = await this.fetchFromApi<BitcoinAddressStats>(`/address/${address}`);
            const chainStats = data.chain_stats;
            const mempoolStats = data.mempool_stats;
            const balance = (chainStats.funded_txo_sum - chainStats.spent_txo_sum) +
                (mempoolStats.funded_txo_sum - mempoolStats.spent_txo_sum);
            return {
                asset: this.config.nativeToken,
                amount: formatUnits(BigInt(balance), 8),
                baseUnits: balance.toString(),
                decimals: 8
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to get balance: ${message}`);
        }
    }

    async getTokenBalance(address: string, tokenSymbol: string): Promise<string> {
        if (tokenSymbol === this.config.nativeToken) {
            return await this.getBalance(address);
        }
        throw new Error(`Token ${tokenSymbol} not supported on Bitcoin network`);
    }

    async transfer(
        from: WalletAccount,
        to: string,
        amount: number | string,
        options: TransferOptions = {}
    ): Promise<string> {
        return (await this.buildTransaction(from, to, amount.toString(), options)).rawTransaction;
    }

    private async buildUnsignedTransaction(
        from: string,
        to: string,
        amount: string,
        options: TransferOptions
    ): Promise<{ psbt: bitcoin.Psbt; feeBaseUnits: bigint; amountBaseUnits: bigint }> {
        if (!this.validateAddress(from) || !this.validateAddress(to)) {
            throw new Error('Invalid Bitcoin address.');
        }

        try {
            const utxos = await this.getUTXOs(from);
            const maximum = amount.trim().toLowerCase() === 'max';
            let amountBaseUnits = maximum ? 0n : parseDecimalToUnits(amount, 8);
            if (amountBaseUnits > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new Error('Bitcoin amount exceeds the safe transaction range.');
            }
            let satoshis = Number(amountBaseUnits);
            const feeRate = options.feeRate ?? this.config.feeRate;
            if (typeof feeRate !== 'number' || !Number.isInteger(feeRate) || feeRate <= 0) {
                throw new Error('Bitcoin fee rate must be configured as a positive integer.');
            }

            const destinationScript = bitcoin.address.toOutputScript(to, this.network);
            const withChange = [destinationScript, bitcoin.address.toOutputScript(from, this.network)];
            const psbt = new bitcoin.Psbt({ network: this.network });
            psbt.setVersion(2);
            psbt.setLocktime(0);

            let totalInputValue = 0;

            for (const utxo of utxos) {
                const txHex = await this.getTransaction(utxo.txid);

                psbt.addInput({
                    hash: utxo.txid,
                    index: utxo.vout,
                    nonWitnessUtxo: Buffer.from(txHex, 'hex'),
                    sequence: 0xffffffff
                });

                totalInputValue += utxo.value;

                const estimatedFee = this.estimateTxSize(psbt.inputCount, withChange) * feeRate;
                if (!maximum && totalInputValue >= satoshis + estimatedFee) {
                    break;
                }
            }

            const singleOutputFee = this.estimateTxSize(psbt.inputCount, [destinationScript]) * feeRate;
            if (maximum) {
                satoshis = totalInputValue - singleOutputFee;
                if (!Number.isSafeInteger(satoshis) || satoshis <= 546) {
                    throw new Error('Insufficient spendable Bitcoin balance after fees.');
                }
                amountBaseUnits = BigInt(satoshis);
            }
            // Dust change is left to the fee, so it needs no output and no fee for one.
            const changeValue = totalInputValue - satoshis - this.estimateTxSize(psbt.inputCount, withChange) * feeRate;
            if (totalInputValue < satoshis + singleOutputFee) {
                throw new Error('Insufficient balance for the transaction including fees.');
            }

            psbt.addOutput({
                address: to,
                value: BigInt(satoshis)
            });

            let returnedChange = 0;
            if (changeValue > 546) {
                psbt.addOutput({
                    address: from,
                    value: BigInt(changeValue)
                });
                returnedChange = changeValue;
            }

            return {
                psbt,
                feeBaseUnits: BigInt(totalInputValue - satoshis - returnedChange),
                amountBaseUnits
            };

        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to create transaction: ${message}`);
        }
    }

    private async buildTransaction(from: WalletAccount, to: string, amount: string, options: TransferOptions) {
        const built = await this.buildUnsignedTransaction(from.address, to, amount, options);
        this.checkFeeLimit(built.feeBaseUnits, options.maxFeeBaseUnits);
        try {
            signBitcoinTransaction(built.psbt, from.privateKey, this.network);
            return { rawTransaction: built.psbt.extractTransaction().toHex(),
                feeBaseUnits: built.feeBaseUnits, amountBaseUnits: built.amountBaseUnits };
        } catch (error) {
            throw new Error(`Failed to create transaction: ${(error as Error).message}`);
        }
    }

    private describeTransfer(from: string, to: string, built: { feeBaseUnits: bigint; amountBaseUnits: bigint }): TransferEstimate {
        return {
            from, to, asset: this.config.nativeToken,
            amount: formatUnits(built.amountBaseUnits, 8), amountBaseUnits: built.amountBaseUnits.toString(),
            fee: { asset: this.config.nativeToken, amount: formatUnits(built.feeBaseUnits, 8),
                baseUnits: built.feeBaseUnits.toString(), decimals: 8, estimated: true }
        };
    }

    async estimateTransfer(from: string, to: string, amount: string, asset: string, options: TransferOptions = {}): Promise<TransferEstimate> {
        if (asset.toUpperCase() !== this.config.nativeToken) throw new Error(`Token ${asset} not supported on Bitcoin network`);
        return this.describeTransfer(from, to, await this.buildUnsignedTransaction(from, to, amount, options));
    }

    async prepareTransfer(
        from: WalletAccount,
        to: string,
        amount: string,
        asset: string,
        options: TransferOptions = {}
    ): Promise<PreparedTransfer> {
        if (asset.toUpperCase() !== this.config.nativeToken) {
            throw new Error(`Token ${asset} not supported on Bitcoin network`);
        }

        const built = await this.buildTransaction(from, to, amount, options);
        const transaction = bitcoin.Transaction.fromHex(built.rawTransaction);

        return { ...this.describeTransfer(from.address, to, built),
            transactionHash: transaction.getId(), rawTransaction: built.rawTransaction };
    }

    async getTransaction(txid: string): Promise<string> {
        try {
            return await this.fetchFromApi(`/tx/${txid}/hex`, {}, 'text');
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to get transaction: ${message}`);
        }
    }

    /** Each output is its 8-byte value, a 1-byte script length and the script. */
    estimateTxSize(numInputs: number, outputScripts: Uint8Array[]): number {
        return numInputs * 68 + outputScripts.reduce((size, script) => size + 9 + script.length, 0) + 10;
    }

    createAccountDetails(keyPair: BitcoinKeyPair): WalletAccount {
        const { address } = bitcoin.payments.p2wpkh({
            pubkey: Buffer.from(keyPair.publicKey),
            network: this.network
        });

        if (!address) {
            throw new Error('Failed to derive Bitcoin address.');
        }

        return {
            address,
            privateKey: keyPair.toWIF(),
            publicKey: Buffer.from(keyPair.publicKey).toString('hex')
        };
    }

    async createAccount(): Promise<WalletAccount> {
        const keyPair = ECPair.makeRandom({ network: this.network });
        return this.createAccountDetails(keyPair);
    }

    validatePrivateKey(privateKeyWIF: string): boolean {
        try {
            ECPair.fromWIF(privateKeyWIF, this.network);
            return true;
        } catch {
            return false;
        }
    }

    async privateKeyToAccount(privateKeyWIF: string): Promise<WalletAccount> {
        try {
            const keyPair = ECPair.fromWIF(privateKeyWIF, this.network);
            return this.createAccountDetails(keyPair);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to derive account from private key: ${message}`);
        }
    }

    async accountFromMnemonic(mnemonic: string): Promise<WalletAccount> {
        const seed = await bip39.mnemonicToSeed(mnemonic);
        const root = bip32.fromSeed(Buffer.from(seed), this.network);
        const path = `m/84'/0'/0'/0/0`;
        const child = root.derivePath(path);

        if (!child.privateKey) {
            throw new Error('Failed to derive Bitcoin private key from mnemonic.');
        }

        const privateKeyBuffer = Buffer.isBuffer(child.privateKey) 
            ? child.privateKey 
            : Buffer.from(child.privateKey);
        
        const keyPair = ECPair.fromPrivateKey(privateKeyBuffer, { network: this.network });
        
        const { address } = bitcoin.payments.p2wpkh({
            pubkey: keyPair.publicKey,
            network: this.network
        });

        if (!address) {
            throw new Error('Failed to derive Bitcoin address from mnemonic.');
        }

        return {
            address,
            privateKey: keyPair.toWIF(),
            publicKey: Buffer.from(keyPair.publicKey).toString('hex'),
            mnemonic
        };
    }

    async createAccountFromMnemonic(wordCount: 12 | 24 = 12): Promise<WalletAccount> {
        try {
            const strength = wordCount === 24 ? 256 : 128;
            const mnemonic = bip39.generateMnemonic(wordlist, strength);
            return this.accountFromMnemonic(mnemonic);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error('Failed to create account from mnemonic: ' + message);
        }
    }

    validateMnemonic(mnemonic: string): boolean {
        return bip39.validateMnemonic(mnemonic, wordlist);
    }

    satoshisToBTC(satoshis: number): string {
        return formatUnits(BigInt(satoshis), 8);
    }

    BTCToSatoshis(btc: number | string): number {
        const units = parseDecimalToUnits(btc.toString(), 8);
        if (units > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error('Bitcoin amount exceeds the safe transaction range.');
        }
        return Number(units);
    }

    async getUTXOs(address: string): Promise<BitcoinUtxo[]> {
        try {
            return await this.fetchFromApi<BitcoinUtxo[]>(`/address/${address}/utxo`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to get UTXOs: ${message}`);
        }
    }

    async handleNativeTransfer(
        from: WalletAccount,
        to: string,
        amount: number | string,
        options: TransferOptions = {}
    ): Promise<string> {
        return this.transfer(from, to, amount, options);
    }

    async sendSignedTransaction(signedTx: SignedTransaction | string): Promise<BitcoinBroadcastResult> {
        const rawTransaction = typeof signedTx === 'string' ? signedTx : signedTx.rawTransaction;
        if (!rawTransaction) {
            throw new Error('Signed transaction rawTransaction is required.');
        }

        try {
            const txHash = await this.fetchFromApi(
                '/tx',
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'text/plain'
                    },
                    body: rawTransaction
                },
                'text'
            );
            return { transactionHash: txHash };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to broadcast transaction: ${message}`);
        }
    }

    async getTransactionStatus(transactionHash: string): Promise<TransactionStatus> {
        const response = await request(`${this.url}/tx/${transactionHash}/status`);
        if (response.status === 404) {
            return { state: 'not_found', transactionHash };
        }
        if (!response.ok) {
            throw new Error(`Failed to get transaction status: ${response.status} ${response.statusText}`);
        }

        const status = await response.json() as BitcoinTransactionStatus;
        return {
            state: status.confirmed ? 'confirmed' : 'submitted',
            transactionHash
        };
    }

    /** The cursor is the newest confirmed transaction read. */
    async recentTransfers(address: string, limit: number, cursor?: string): Promise<TransferScan> {
        if (!this.validateAddress(address)) throw new Error('Invalid Bitcoin address.');
        const script = Buffer.from(bitcoin.address.toOutputScript(address, this.network)).toString('hex');
        const transfers: ChainTransfer[] = [];
        let page = await this.fetchFromApi<EsploraTransaction[]>(`/address/${address}/txs`);
        const next = page.find(tx => tx.status.confirmed)?.txid ?? cursor;
        for (;;) {
            for (const tx of page) {
                if (tx.txid === cursor) return { transfers, ...(next ? { cursor: next } : {}) };
                const spent = tx.vin.some(input => input.prevout?.scriptpubkey === script);
                const others = tx.vout.filter(output => output.scriptpubkey !== script);
                const kept = tx.vout.filter(output => output.scriptpubkey === script);
                // An outgoing transfer pays everyone else; one that only pays this address back moved funds to itself.
                const paid = spent ? (others.length ? others : kept) : kept;
                const amount = paid.reduce((sum, output) => sum + BigInt(output.value), 0n);
                if (amount === 0n) continue;
                const first = tx.vin[0];
                transfers.push({
                    id: tx.txid,
                    hash: tx.txid,
                    direction: spent ? 'out' : 'in',
                    counterparty: spent ? others[0]?.scriptpubkey_address ?? address
                        : first.is_coinbase ? 'coinbase' : first.prevout?.scriptpubkey_address ?? 'unknown',
                    asset: this.config.nativeToken,
                    amount: formatUnits(amount, 8),
                    ...(tx.status.block_time ? { timestamp: new Date(tx.status.block_time * 1000).toISOString() } : {}),
                    state: tx.status.confirmed ? 'confirmed' : 'pending'
                });
            }
            const confirmed = page.filter(tx => tx.status.confirmed);
            if ((cursor === undefined && transfers.length >= limit) || confirmed.length < ESPLORA_PAGE) {
                return { transfers, ...(next ? { cursor: next } : {}) };
            }
            page = await this.fetchFromApi<EsploraTransaction[]>(`/address/${address}/txs/chain/${confirmed.at(-1)!.txid}`);
        }
    }

    async fetchFromApi(path: string, options: RequestInit | undefined, responseType: 'text'): Promise<string>;
    async fetchFromApi<T>(path: string, options?: RequestInit, responseType?: 'json'): Promise<T>;
    async fetchFromApi<T>(
        path: string,
        options: RequestInit = {},
        responseType: 'json' | 'text' = 'json'
    ): Promise<T | string> {
        const response = await request(`${this.url}${path}`, options);

        if (!response.ok) {
            const errorBody = await response.text();
            const details = errorBody ? ` - ${errorBody}` : '';
            throw new Error(`${response.status} ${response.statusText}${details}`);
        }

        return responseType === 'text' ? response.text() : response.json();
    }

    async transferToken(): Promise<never> {
        throw new Error('Tokens are not supported on Bitcoin network');
    }

    async estimateGas(): Promise<never> {
        throw new Error('Gas estimation is not supported on Bitcoin network');
    }

    async getGasPrice(): Promise<never> {
        throw new Error('Gas price is not supported on Bitcoin network');
    }
} 

export function signBitcoinTransaction(psbt: bitcoin.Psbt, privateKey: string, network: bitcoin.Network): void {
    const keyPair = ECPair.fromWIF(privateKey, network);
    for (let i = 0; i < psbt.inputCount; i++) {
        psbt.signInput(i, keyPair);
        if (!psbt.validateSignaturesOfInput(i, (pubkey, hash, signature) =>
            ECPair.fromPublicKey(pubkey).verify(hash, signature))) {
            throw new Error(`Signature validation failed for input ${i}`);
        }
    }
    psbt.finalizeAllInputs();
}
