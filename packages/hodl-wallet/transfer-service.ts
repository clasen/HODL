import { sha256 } from '#environment';
import { normalizeDecimal } from './amounts.js';
import { AgentError } from './agent-errors.js';
import { sameAddress } from './network-registry.js';
import { clearSensitiveData } from './sensitive-data.js';
import type { WalletStore } from './wallet-store.js';
import { assertNoActiveSwap } from './swap/service.js';
import type { BaseNetworkContract, NetworkPlugin, PreparedTransfer, TransactionStatus, WalletAccount } from './network/types.js';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const REPLACED_MESSAGE = 'Another transaction with the same nonce was confirmed, so this one will never be sent.';

type StoredSendRequest = PreparedTransfer & {
    fingerprint: string;
    state: 'prepared' | 'broadcasting' | 'submitted' | 'confirmed' | 'failed' | 'broadcast_unknown';
    network: string;
    createdAt: string;
    updatedAt: string;
    /** Failed because another transaction used its nonce, rather than reverting. */
    replaced?: true;
};

/** What the network reports of a saved transaction, or that it can never be mined because its nonce was used. */
type Observed = TransactionStatus['state'] | 'replaced';

type TransferRequest = {
    wallet: string;
    to: string;
    asset: string;
    amount: string;
    dryRun: boolean;
    requestId?: string;
};

export type TransferResult = Omit<PreparedTransfer, 'rawTransaction'> & {
    network: string;
    status: StoredSendRequest['state'] | 'dry-run';
    requestId?: string;
};

/** Only an unresolved broadcast by this sender blocks a new payment on the network. */
export function blocksPayment(transfer: TransferResult, plugin: NetworkPlugin, sender: string): boolean {
    return transfer.network === plugin.id && sameAddress(plugin.family, transfer.from, sender) &&
        (transfer.status === 'prepared' || transfer.status === 'broadcasting' || transfer.status === 'broadcast_unknown');
}

// The caller owns the connected database and holds its profile lock.
export class TransferService {
    constructor(
        private readonly db: WalletStore,
        private readonly plugin: NetworkPlugin,
        private readonly network: BaseNetworkContract
    ) {}

    async list(): Promise<Array<TransferResult & { createdAt: string }>> {
        const entries = await this.db.entries('sendRequest') as Array<[string, StoredSendRequest]> || [];
        try {
            return entries.filter(([, stored]) => stored.network === this.plugin.id)
                .map(([id, stored]) => ({ ...this.publicTransfer(stored, stored.state, id), createdAt: stored.createdAt }));
        } finally {
            clearSensitiveData(entries);
        }
    }

    async track(requestId: string): Promise<TransferResult> {
        if (!REQUEST_ID_PATTERN.test(requestId)) throw new AgentError('INVALID_ARGUMENT', 'A valid request ID is required.', 2);
        const stored = await this.db.get('sendRequest', requestId) as StoredSendRequest | undefined;
        if (!stored || stored.network !== this.plugin.id) {
            clearSensitiveData(stored);
            throw new AgentError('INVALID_ARGUMENT', 'Transfer not found on this network.', 2);
        }
        try {
            if (stored.state !== 'confirmed' && stored.state !== 'failed') {
                const previous = stored.state;
                stored.state = this.settle(stored, await this.transactionStatus(stored, requestId), previous === 'prepared' ? 'prepared' : 'broadcast_unknown');
                if (stored.state !== previous) await this.save(stored, requestId);
            }
            return this.publicTransfer(stored, stored.state, requestId);
        } finally { clearSensitiveData(stored); }
    }

    async send(request: TransferRequest): Promise<TransferResult> {
        const asset = request.asset.toUpperCase();
        if (asset !== this.plugin.nativeToken && !this.plugin.tokens[asset]) {
            throw new AgentError('INVALID_ARGUMENT', `Asset ${asset} is not configured for ${this.plugin.id}.`, 2);
        }
        let amount: string;
        try { amount = request.amount.trim().toLowerCase() === 'max' ? 'max' : normalizeDecimal(request.amount); }
        catch (error) { throw new AgentError('INVALID_ARGUMENT', (error as Error).message, 2); }
        if (!request.dryRun && (!request.requestId || !REQUEST_ID_PATTERN.test(request.requestId))) {
            throw new AgentError('INVALID_ARGUMENT', 'A valid request ID is required.', 2);
        }

        const account = await this.db.get('account', this.plugin.NetworkClass.name) as WalletAccount | undefined;
        if (!account) {
            throw new AgentError('ACCOUNT_NOT_FOUND', `Wallet profile has no ${this.plugin.family} account.`, 3);
        }
        let stored: StoredSendRequest | undefined;
        try {
            if (request.dryRun) {
                const prepared = await this.prepare(account, request.to, amount, asset);
                try { return this.publicTransfer(prepared, 'dry-run'); }
                finally { clearSensitiveData(prepared); }
            }
            const requestId = request.requestId!;
            stored = (await this.db.get('sendRequest', requestId) ?? undefined) as StoredSendRequest | undefined;
            if (amount === 'max' && stored) amount = stored.amount;
            const fingerprint = () => sha256(JSON.stringify({
                wallet: request.wallet,
                network: this.plugin.id,
                chainId: this.plugin.chainId ?? null,
                from: this.plugin.family === 'evm' ? account.address.toLowerCase() : account.address,
                to: this.plugin.family === 'evm' ? request.to.toLowerCase() : request.to,
                asset,
                amount
            }));
            if (stored && stored.fingerprint !== await fingerprint()) {
                throw new AgentError('IDEMPOTENCY_CONFLICT', 'Request ID was already used with different transfer parameters.', 3);
            }
            if (stored) {
                if (stored.state === 'failed') throw this.failed(stored, requestId);
                if (stored.state === 'confirmed') return this.publicTransfer(stored, stored.state, requestId);
                if (stored.state !== 'prepared') {
                    const status = await this.transactionStatus(stored, requestId);
                    if (status !== 'not_found') {
                        stored.state = this.settle(stored, status, stored.state);
                        await this.save(stored, requestId);
                        if (stored.state === 'failed') throw this.failed(stored, requestId);
                        return this.publicTransfer(stored, stored.state, requestId);
                    }
                    if (stored.state === 'submitted') {
                        throw new AgentError('BROADCAST_UNKNOWN', 'The previously submitted transaction is no longer reported by the provider.', 5,
                            { transactionHash: stored.transactionHash, requestId });
                    }
                }
            } else {
                await assertNoActiveSwap(this.db, this.plugin.id);
                const unresolved = (await this.list()).find(candidate => blocksPayment(candidate, this.plugin, account.address));
                if (unresolved) {
                    throw new AgentError('BROADCAST_UNKNOWN', 'Another transfer on this network has unresolved broadcast state.', 5,
                        { requestId: unresolved.requestId, transactionHash: unresolved.transactionHash });
                }
                const prepared = await this.prepare(account, request.to, amount, asset);
                const now = new Date().toISOString();
                if (amount === 'max') amount = prepared.amount;
                stored = { ...prepared, fingerprint: await fingerprint(), state: 'prepared', network: this.plugin.id, createdAt: now, updatedAt: now };
                clearSensitiveData(prepared);
                await this.save(stored, requestId);
            }

            stored.state = 'broadcasting';
            await this.save(stored, requestId);
            try {
                await this.network.sendSignedTransaction(stored.rawTransaction);
                stored.state = this.plugin.family === 'bitcoin' ? 'submitted' : 'confirmed';
            } catch {
                try { stored.state = this.settle(stored, await this.observe(stored), 'broadcast_unknown'); }
                catch { stored.state = 'broadcast_unknown'; }
            }
            const status = stored.state;
            await this.save(stored, requestId);
            if (status === 'failed') throw this.failed(stored, requestId);
            if (status === 'broadcast_unknown') {
                throw new AgentError('BROADCAST_UNKNOWN', 'The provider did not confirm whether the signed transaction was accepted.', 5,
                    { transactionHash: stored.transactionHash, requestId });
            }
            return this.publicTransfer(stored, status, requestId);
        } finally {
            clearSensitiveData(account);
            clearSensitiveData(stored);
        }
    }

    private async save(stored: StoredSendRequest, requestId: string): Promise<void> {
        stored.updatedAt = new Date().toISOString();
        await this.db.set('sendRequest', requestId, stored);
        await this.db.flush();
    }

    private failed(stored: StoredSendRequest, requestId: string): AgentError {
        return new AgentError('TRANSFER_FAILED', stored.replaced ? REPLACED_MESSAGE : 'The transaction was mined but reverted.', 5,
            { transactionHash: stored.transactionHash, requestId });
    }

    /** The state for what was observed; `unseen` is kept while the network does not report the transaction. */
    private settle(stored: StoredSendRequest, observed: Observed, unseen: StoredSendRequest['state']): StoredSendRequest['state'] {
        if (observed === 'replaced') stored.replaced = true;
        return observed === 'not_found' ? unseen : observed === 'replaced' ? 'failed' : observed;
    }

    /**
     * A transaction the network no longer reports, whose nonce a finalized transaction already used, can never be mined,
     * so giving up on it cannot pay twice. Its own hash is read again in case that transaction was this one.
     */
    private async observe(stored: StoredSendRequest): Promise<Observed> {
        const { state } = await this.network.getTransactionStatus(stored.transactionHash);
        if (state !== 'not_found' || !this.network.superseded || !await this.network.superseded(stored.rawTransaction)) return state;
        const again = (await this.network.getTransactionStatus(stored.transactionHash)).state;
        return again === 'not_found' ? 'replaced' : again;
    }

    private async transactionStatus(stored: StoredSendRequest, requestId: string): Promise<Observed> {
        try { return await this.observe(stored); }
        catch {
            throw new AgentError('NETWORK_ERROR', 'Unable to update the saved transaction status. Retry with the same request ID.', 4,
                { transactionHash: stored.transactionHash, requestId });
        }
    }

    private async prepare(account: WalletAccount, to: string, amount: string, asset: string): Promise<PreparedTransfer> {
        if (!this.network.validateAddress(to)) {
            throw new AgentError('INVALID_ARGUMENT', 'Invalid recipient address.', 2);
        }
        try { return await this.network.prepareTransfer(account, to, amount, asset); }
        catch (error) {
            if (error instanceof TypeError) throw new AgentError('INVALID_ARGUMENT', error.message, 2);
            throw new AgentError('TRANSFER_FAILED', (error as Error).message, 5);
        }
    }

    private publicTransfer(prepared: PreparedTransfer, status: TransferResult['status'], requestId?: string): TransferResult {
        return {
            ...(requestId ? { requestId } : {}),
            status,
            network: this.plugin.id,
            from: prepared.from,
            to: prepared.to,
            asset: prepared.asset,
            amount: prepared.amount,
            amountBaseUnits: prepared.amountBaseUnits,
            fee: prepared.fee,
            transactionHash: prepared.transactionHash
        };
    }
}
