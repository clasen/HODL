import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import { NodeSession } from '../node-session.js';
import { ProfileLock } from '../profile-lock.js';
import Persist from '../persist.js';
import { readStoredProfile } from './stored-profile.js';
import { REPLACED_MESSAGE, TransferService } from '../transfer-service.js';
import { WalletService } from '../wallet-service.js';
import { NetworkRegistry } from '../network-registry.js';
import * as bitcoin from 'bitcoinjs-lib';
import BitcoinNetwork from '../network/lib/BitcoinNetwork.js';
import Web3Network from '../network/lib/Web3Network.js';
import { keccak256, pad, toHex } from 'viem';
import btc from '../network/btc.js';
import type { NetworkPlugin, PreparedTransfer, TransactionStatus, WalletAccount } from '../network/types.js';

const FROM = 'bc1qyl7wjm2ldfezgnjk2c78adqlk7dvtm8sd7gn0q';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const request = { wallet: 'default', to: FROM, asset: 'BTC', amount: '0.001', dryRun: false, requestId: 'test-send' };

async function fixture(family: 'bitcoin' | 'evm' = 'bitcoin') {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hodl-transfer-'));
    const state = {
        signs: 0, broadcasts: [] as string[], failBroadcast: false, failStatus: false,
        status: 'not_found' as TransactionStatus['state'], statuses: [] as TransactionStatus['state'][], superseded: false
    };
    class FakeNetwork extends BitcoinNetwork {
        async prepareTransfer(from: WalletAccount, to: string, amount: string, asset: string): Promise<PreparedTransfer> {
            state.signs++;
            return {
                from: from.address, to, amount, asset, amountBaseUnits: '100000',
                fee: { asset: 'BTC', amount: '0.00001', baseUnits: '1000', decimals: 8, estimated: true },
                rawTransaction: `signed-fixture-${state.signs}`, transactionHash: String(state.signs).padStart(64, '0')
            };
        }
        async sendSignedTransaction(raw: string) {
            const data = await readStoredProfile(directory, 'fixture-password');
            const stored = Object.values(data.sendRequest).find((value: any) => value.rawTransaction === raw) as any;
            assert.equal(stored.state, 'broadcasting');
            assert.equal(fs.statSync(path.join(directory, 'persist.json')).mode & 0o777, 0o600);
            state.broadcasts.push(raw);
            if (state.failBroadcast) throw new Error('Response lost after submission');
            return { transactionHash: stored.transactionHash };
        }
        async getTransactionStatus(transactionHash: string): Promise<TransactionStatus> {
            if (state.failStatus) throw new Error('RPC unavailable');
            return { state: state.statuses.shift() ?? state.status, transactionHash };
        }
        async superseded() { return state.superseded; }
    }
    const plugin: NetworkPlugin = { ...btc, id: family === 'evm' ? 'bsc' : 'btc', family, NetworkClass: FakeNetwork };
    let db = new Persist({ path: directory, encryptionKey: 'fixture-password' });
    await db.connect();
    await db.set('account', FakeNetwork.name, { address: FROM, privateKey: 'fixture-only-key' });
    return {
        directory, state, plugin,
        get db() { return db; },
        service() { return new TransferService(db, plugin, new FakeNetwork(plugin)); },
        wallet() { return new WalletService({ rootDir: directory, registry: new NetworkRegistry([plugin]) }); },
        async reopen() {
            await db.dispose();
            db = new Persist({ path: directory, encryptionKey: 'fixture-password' });
            await db.connect();
        },
        async close() { await db.dispose(); fs.rmSync(directory, { recursive: true, force: true }); }
    };
}

async function interactiveSession(t: TestContext) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hodl-session-'));
    t.mock.method(os, 'homedir', () => home);
    const lock = new ProfileLock(path.join(home, 'profile.lock'));
    lock.acquire();
    const session = new NodeSession('fixture-password', lock);
    t.after(async () => {
        await session.close();
        fs.rmSync(home, { recursive: true, force: true });
    });
    await session.connect();
    const select = (id: string) => session.selectNetwork(new NetworkRegistry().get(id));
    await select('eth');
    return { session, select };
}

test('account details only show a phrase that restores the selected account', async t => {
    const { session, select } = await interactiveSession(t);
    await session.createAccount(12);
    const original = await session.address();
    await select('btc');
    await session.createAccount(24);
    await select('eth');
    const details = await session.accountDetails();
    assert.ok(details?.mnemonic);
    assert.equal((await session.network.accountFromMnemonic(details.mnemonic)).address, original);
    await session.importPrivateKey((await session.network.createAccount()).privateKey);
    assert.ok(!(await session.accountDetails())?.mnemonic);
    await session.createAccount('random');
    assert.ok(!(await session.accountDetails())?.mnemonic);
    await select('btc');
    assert.ok((await session.accountDetails())?.mnemonic);
});

test('clearing the selected address book keeps contacts on other networks', async t => {
    const { session, select } = await interactiveSession(t);
    await session.contacts.set('first', 'Alice');
    await select('btc');
    await session.contacts.set('second', 'Bob');
    await session.contacts.clear();
    assert.deepEqual(await session.contacts.list(), []);
    await select('eth');
    assert.equal(await session.contacts.get('first'), 'Alice');
});

test('pending sends stay with their sender across account replacements', async t => {
    const { session } = await interactiveSession(t);
    const account = await session.network.createAccount();
    await session.importPrivateKey(account.privateKey);
    const draft = { to: account.address, amount: '1', asset: 'ETH' };
    session.network.prepareTransfer = async from => ({
        ...draft, from: from.address, amountBaseUnits: '1000000000000000000',
        fee: { asset: 'ETH', amount: '0', baseUnits: '0', decimals: 18, estimated: true },
        rawTransaction: 'fixture', transactionHash: from.address
    });
    session.network.getTransactionStatus = async transactionHash => ({ transactionHash, state: 'not_found' });
    session.network.superseded = async () => false;
    session.network.sendSignedTransaction = async () => { throw new Error('Response lost'); };
    await assert.rejects(session.transfers.send(draft, 'first'), { code: 'BROADCAST_UNKNOWN' });
    await session.createAccount('random');
    assert.deepEqual(await session.transfers.pending(), []);
    await assert.rejects(session.transfers.send(draft, 'first'), { code: 'IDEMPOTENCY_CONFLICT' });
    session.network.sendSignedTransaction = async () => {};
    assert.equal((await session.transfers.send(draft, 'second')).status, 'confirmed');
    await session.importPrivateKey(account.privateKey);
    assert.deepEqual((await session.transfers.pending()).map(tx => tx.requestId), ['first']);
    await assert.rejects(session.transfers.send(draft, 'third'), { code: 'BROADCAST_UNKNOWN' });
});

test('recorded transfers stay on their own network when the native token is shared', async t => {
    const { session, select } = await interactiveSession(t);
    await session.createAccount('random');
    const from = await session.address();
    const draft = { to: from, amount: '1', asset: 'ETH' };
    for (const id of ['eth', 'op', 'arb']) {
        await select(id);
        session.network.getAssetBalance = async (_address, asset) => ({ asset, amount: '0', baseUnits: '0', decimals: 18 });
        await session.transfers.record({
            ...draft, from, network: id, transactionHash: id, status: 'confirmed', amountBaseUnits: '1000000000000000000',
            fee: { asset: 'ETH', amount: '0', baseUnits: '0', decimals: 18, estimated: true }
        }, draft);
    }
    for (const id of ['eth', 'op', 'arb']) {
        await select(id);
        assert.deepEqual((await session.sentTransfers()).map(tx => tx.url), [session.plugin.explorer + id]);
    }
});

test('a successful replacement receipt cannot confirm the original EVM payment', async () => {
    const network = new Web3Network(new NetworkRegistry().get('eth'));
    const client = (network as any).client;
    const raw = '0x1234';
    const hash = keccak256(raw);
    const other = keccak256('0x5678');
    client.sendRawTransaction = async () => hash;
    client.waitForTransactionReceipt = async () => ({ status: 'success', transactionHash: other });
    await assert.rejects(network.sendSignedTransaction(raw), /hash/i);
    client.getTransactionReceipt = client.waitForTransactionReceipt;
    await assert.rejects(network.getTransactionStatus(hash), /hash/i);
    client.waitForTransactionReceipt = async () => ({ status: 'success', transactionHash: hash });
    await network.sendSignedTransaction(raw);
    client.sendRawTransaction = async () => other;
    await assert.rejects(network.sendSignedTransaction(raw), /hash/i);
});

test('submitted Bitcoin transaction is refreshed through the CLI service without signing or broadcasting again', async () => {
    const f = await fixture();
    try {
        const result = await f.service().send(request);
        assert.equal(result.status, 'submitted');
        await f.db.dispose();
        f.state.status = 'confirmed';
        const updated = await f.wallet().send({ ...request, password: 'fixture-password', network: 'btc' });
        assert.equal(updated.status, 'confirmed');
        assert.equal(updated.transactionHash, result.transactionHash);
        assert.equal(f.state.signs, 1);
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('lost response is recoverable across restart, blocks another payment and reuses the signed bytes', async () => {
    const f = await fixture();
    try {
        f.state.failBroadcast = true;
        await assert.rejects(f.service().send(request), { code: 'BROADCAST_UNKNOWN' });
        await f.reopen();
        const [saved] = await f.service().list();
        assert.equal(saved.status, 'broadcast_unknown');
        assert.equal('rawTransaction' in saved, false);
        await assert.rejects(f.service().send({ ...request, requestId: 'another-payment' }), { code: 'BROADCAST_UNKNOWN' });
        await assert.rejects(f.service().send({ ...request, amount: '0.002' }), { code: 'IDEMPOTENCY_CONFLICT' });
        f.state.failBroadcast = false;
        assert.equal((await f.service().send(request)).status, 'submitted');
        assert.equal(f.state.signs, 1);
        assert.deepEqual(f.state.broadcasts, ['signed-fixture-1', 'signed-fixture-1']);
    } finally { await f.close(); }
});

test('a transaction already found on chain is not broadcast again after a lost response', async () => {
    const f = await fixture();
    try {
        f.state.failBroadcast = true;
        await assert.rejects(f.service().send(request), { code: 'BROADCAST_UNKNOWN' });
        await f.reopen();
        f.state.status = 'confirmed';
        assert.equal((await f.service().send(request)).status, 'confirmed');
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('status errors and missing submitted transactions preserve the record without a new broadcast', async () => {
    const f = await fixture();
    try {
        await f.service().send(request);
        f.state.failStatus = true;
        await assert.rejects(f.service().send(request), { code: 'NETWORK_ERROR' });
        f.state.failStatus = false;
        await assert.rejects(f.service().send(request), { code: 'BROADCAST_UNKNOWN' });
        assert.equal((await f.service().list())[0].status, 'submitted');
        f.state.status = 'submitted';
        assert.equal((await f.service().send(request)).status, 'submitted');
        assert.equal(f.state.signs, 1);
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('an EVM transaction found pending after timeout can later be recorded as reverted', async () => {
    const f = await fixture('evm');
    try {
        f.state.failBroadcast = true;
        f.state.status = 'submitted';
        assert.equal((await f.service().send(request)).status, 'submitted');
        f.state.status = 'failed';
        await assert.rejects(f.service().send(request), { code: 'TRANSFER_FAILED' });
        await f.reopen();
        await assert.rejects(f.service().send(request), { code: 'TRANSFER_FAILED' });
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('storage failure before publication never broadcasts and the saved transaction remains recoverable', async () => {
    const f = await fixture();
    try {
        const flush = f.db.flush.bind(f.db);
        f.db.flush = async () => { throw new Error('Disk unavailable'); };
        await assert.rejects(f.service().send(request), /Disk unavailable/);
        assert.equal(f.state.broadcasts.length, 0);
        f.db.flush = flush;
        await f.reopen();
        assert.equal((await f.service().send(request)).status, 'submitted');
        assert.equal(f.state.signs, 1);
    } finally { await f.close(); }
});

test('a crash after publication but before saving its result can be reconciled from broadcasting', async () => {
    const f = await fixture();
    try {
        const set = f.db.set.bind(f.db);
        f.db.set = async (...args: any[]) => {
            if (args[0] === 'sendRequest' && args[2]?.state === 'submitted') throw new Error('Disk unavailable');
            return set(...args);
        };
        await assert.rejects(f.service().send(request), /Disk unavailable/);
        f.db.set = set;
        await f.reopen();
        assert.equal((await f.service().list())[0].status, 'broadcasting');
        f.state.status = 'confirmed';
        assert.equal((await f.service().send(request)).status, 'confirmed');
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('existing sendRequest fingerprints and records remain reusable without migration', async () => {
    const f = await fixture();
    try {
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
            wallet: 'default', network: 'btc', chainId: null, from: FROM, to: FROM, asset: 'BTC', amount: '0.001'
        })).digest('hex');
        await f.db.set('sendRequest', request.requestId, {
            fingerprint, state: 'submitted', network: 'btc', from: FROM, to: FROM, asset: 'BTC',
            amount: '0.001', amountBaseUnits: '100000', fee: {}, transactionHash: 'a'.repeat(64),
            rawTransaction: 'existing-fixture', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        f.state.status = 'confirmed';
        assert.equal((await f.service().send(request)).transactionHash, 'a'.repeat(64));
        assert.equal(f.state.signs, 0);
        assert.equal(f.state.broadcasts.length, 0);
    } finally { await f.close(); }
});

/** The swap route that spends from each fixture family's network. */
const spending = { bitcoin: 'btc-bsc', evm: 'bsc-btc' } as const;

test('an active BSC swap blocks a new transfer in the shared service', async () => {
    const f = await fixture('evm');
    try {
        await f.db.set('swapOperation', 'swap-test', { state: 'deposit_pending', quote: { routeId: 'bsc-btc' } });
        await assert.rejects(f.service().send(request), { code: 'SWAP_IN_PROGRESS' });
        assert.equal(f.state.signs, 0);
        assert.equal(f.state.broadcasts.length, 0);
    } finally { await f.close(); }
});

for (const family of ['bitcoin', 'evm'] as const) {
    for (const state of ['completed', 'partial_completed', 'refunded', 'failed']) {
        test(`${family} transfer is allowed after the blocking swap is saved as ${state}`, async () => {
            const f = await fixture(family);
            try {
                await f.db.set('swapOperation', 'blocking-swap', { state: 'deposit_pending', quote: { routeId: spending[family] } });
                await assert.rejects(f.service().send(request), {
                    code: 'SWAP_IN_PROGRESS', details: { requestId: 'blocking-swap' }
                });
                assert.equal(await f.db.get('sendRequest', request.requestId), null);
                assert.equal(f.state.signs, 0);
                assert.equal(f.state.broadcasts.length, 0);
                await f.db.set('swapOperation', 'blocking-swap', { state, quote: { routeId: spending[family] } });
                await f.service().send(request);
                assert.equal(f.state.signs, 1);
                assert.equal(f.state.broadcasts.length, 1);
            } finally { await f.close(); }
        });
    }
}

for (const family of ['bitcoin', 'evm'] as const) {
    test(`${family} transfer is allowed while a swap only pays out on its network`, async () => {
        const f = await fixture(family);
        try {
            await f.db.set('swapOperation', 'receiving-swap', {
                state: family === 'bitcoin' ? 'btc_confirming' : 'output_confirming',
                quote: { routeId: spending[family === 'bitcoin' ? 'evm' : 'bitcoin'] }
            });
            await f.service().send(request);
            assert.equal(f.state.signs, 1);
            assert.equal(f.state.broadcasts.length, 1);
        } finally { await f.close(); }
    });
}

test('integration runner exits with failure for FAIL results, exceptions and missing plugins', () => {
    const runner = new URL('./test-integration.js', import.meta.url);
    for (const scenario of ['fail', 'throw', 'empty', 'pass']) {
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
            import { fileURLToPath } from 'node:url';
            import { NetworkTester } from ${JSON.stringify(new URL('./test.js', import.meta.url).href)};
            const scenario = ${JSON.stringify(scenario)};
            NetworkTester.prototype.loadNetworkPlugins = async () => {
                if (scenario === 'empty') return [];
                return [{
                    name: 'Fixture', NetworkClass: { name: 'BitcoinNetwork' }, tokens: {},
                    get explorer() { if (scenario === 'throw') throw new Error('Fixture failure'); return scenario === 'fail' ? 'invalid' : 'https://example.invalid/tx/'; }
                }];
            };
            process.argv[1] = fileURLToPath(${JSON.stringify(runner.href)});
            await import(${JSON.stringify(runner.href)});
        `], { encoding: 'utf8', timeout: 20_000 });
        assert.equal(child.status, scenario === 'pass' ? 0 : 1, `${scenario}: ${child.stdout}\n${child.stderr}`);
    }
});

test('interactive transfers survive lost responses and do not report post-send errors as failed payments', () => {
    const moduleUrl = (name: string) => JSON.stringify(new URL(`../${name}.js`, import.meta.url).href);
    for (const scenario of ['lost-response', 'balance-error', 'max']) {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hodl-interactive-'));
        try {
            const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
                import assert from 'node:assert/strict';
                import fs from 'node:fs';
                import os from 'node:os';
                import path from 'node:path';
                import inquirer from 'inquirer';
                import Persist from ${moduleUrl('persist')};
                import BitcoinNetwork from ${moduleUrl('network/lib/BitcoinNetwork')};
                import btc from ${moduleUrl('network/btc')};
                import { NetworkRegistry } from ${moduleUrl('network-registry')};
                import { runCli } from ${moduleUrl('index')};
                assert.equal(os.homedir(), ${JSON.stringify(home)});
                globalThis.fetch = async () => { throw new Error('Network access forbidden in test'); };
                const scenario = ${JSON.stringify(scenario)};
                const root = path.join(os.homedir(), '.HODL');
                fs.mkdirSync(root);
                const db = new Persist({ path: root, encryptionKey: 'fixture-password' });
                await db.connect();
                await db.set('account', 'BitcoinNetwork', { address: ${JSON.stringify(FROM)}, privateKey: 'fixture-only-key' });
                await db.dispose();
                NetworkRegistry.prototype.list = () => [btc];
                let signs = 0, broadcasts = 0, status = 'not_found';
                BitcoinNetwork.prototype.prepareTransfer = async (from, to, amount, asset) => {
                    signs++;
                    if (amount === 'max') amount = '0.001';
                    return {
                        from: from.address, to, amount, asset, amountBaseUnits: '100000',
                        fee: { asset: 'BTC', amount: '0.00001', baseUnits: '1000', decimals: 8, estimated: true },
                        rawTransaction: 'signed-ui-fixture', transactionHash: 'a'.repeat(64)
                    };
                };
                BitcoinNetwork.prototype.sendSignedTransaction = async () => {
                    broadcasts++;
                    if (scenario === 'lost-response') throw new Error('Response lost');
                    return { transactionHash: 'a'.repeat(64) };
                };
                BitcoinNetwork.prototype.getTransactionStatus = async transactionHash => ({ state: status, transactionHash });
                BitcoinNetwork.prototype.recentTransfers = async () => ({ cursor: 'b'.repeat(64), transfers: [
                    { id: 'a'.repeat(64), hash: 'a'.repeat(64), direction: 'out', counterparty: ${JSON.stringify(FROM)}, asset: 'BTC', amount: '0.001', state: 'pending' },
                    { id: 'b'.repeat(64), hash: 'b'.repeat(64), direction: 'in', counterparty: 'bc1qsender', asset: 'BTC', amount: '0.5', timestamp: '2026-01-01T00:00:00Z', state: 'confirmed' }
                ] });
                BitcoinNetwork.prototype.getAssetBalance = async () => {
                    if (scenario === 'balance-error') throw new Error('Balance RPC unavailable');
                    return { asset: 'BTC', amount: '1', baseUnits: '100000000', decimals: 8 };
                };
                const actions = ['transferFunds', ...(scenario === 'lost-response' ? ['transferFunds', 'transferFunds'] : []), 'showTransactions', 'exit'];
                let resumes = 0;
                const prompts = {
                    'What would you like to do?': 'action', 'A previous transfer is still pending:': 'requestId',
                    'Password:': 'key', 'Recipient address:': 'recipient', 'Amount to transfer (or max):': 'amount',
                    'Name for the address book (leave empty to skip):': 'name'
                };
                inquirer.prompt = async question => {
                    const name = question.message.startsWith('Confirm transfer') ? 'confirmTransaction' : prompts[question.message];
                    if (name === 'action') { assert.ok(actions.length); return { [question.name]: actions.shift() }; }
                    if (name === 'requestId') {
                        resumes++;
                        status = resumes === 1 ? 'submitted' : 'confirmed';
                        return { [question.name]: question.choices[0].value };
                    }
                    const answers = { key: 'fixture-password', recipient: ${JSON.stringify(FROM)}, amount: scenario === 'max' ? ' MAX ' : '0.001', confirmTransaction: true, name: '' };
                    assert.ok(name in answers, 'Unexpected prompt: ' + question.message);
                    return { [question.name]: answers[name] };
                };
                await runCli([]);
                assert.equal(signs, scenario === 'max' ? 2 : 1);
                assert.equal(broadcasts, 1);
                assert.equal(actions.length, 0);
                const read = new Persist({ path: root, encryptionKey: 'fixture-password' });
                await read.connect();
                const requests = await read.values('sendRequest');
                const snapshot = await read.get('chainTransfers', ${JSON.stringify(FROM)}, btc.storageName ?? btc.name);
                assert.deepEqual([snapshot.cursor, snapshot.transfers.map(tx => tx.state)], ['b'.repeat(64), ['pending', 'confirmed']]);
                assert.equal(requests.length, 1);
                assert.equal(requests[0].state, scenario === 'lost-response' ? 'confirmed' : 'submitted');
                if (scenario === 'lost-response') assert.equal((await read.values('transactions', ${JSON.stringify(FROM)}, 'BTC')).length, 1);
                await read.dispose();
            `], { encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 30_000 });
            const output = child.stdout + child.stderr;
            assert.equal(child.status, 0, output);
            assert.match(output, /Transaction submitted; awaiting confirmation/);
            assert.doesNotMatch(output, /Transaction failed/);
            assert.match(output, /bc1qsender/);
            assert.doesNotMatch(output, /Could not check recent transfers/);
            if (scenario === 'balance-error') {
                assert.match(output, /Transfer recorded; could not update/);
                assert.doesNotMatch(output, /Transaction confirmed!/);
                assert.match(output, /submitted/);
            } else if (scenario === 'max') {
                assert.match(output, /Maximum: 0.001 BTC/);
                assert.doesNotMatch(output, /NaN/);
            } else {
                assert.match(output, /Transaction confirmed!/);
                assert.match(output, /Saved transfer:/);
            }
        } finally { fs.rmSync(home, { recursive: true, force: true }); }
    }
});

test('max retries and menu recovery reuse the resolved amount without signing again', async () => {
    const f = await fixture();
    try {
        const original = f.service();
        const network = (original as any).network;
        const prepare = network.prepareTransfer.bind(network);
        network.prepareTransfer = (from: WalletAccount, to: string, amount: string, asset: string) =>
            prepare(from, to, amount === 'max' ? '0.001' : amount, asset);
        const sent = await original.send({ ...request, amount: 'MAX' });
        assert.equal(sent.amount, '0.001');
        f.state.status = 'confirmed';
        await f.reopen();
        assert.equal((await f.service().send({ ...request, amount: 'max' })).transactionHash, sent.transactionHash);
        assert.equal((await f.service().send(request)).transactionHash, sent.transactionHash);
        assert.equal(f.state.signs, 1);
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('EVM max reserves gas for native funds and sends the full token balance', async () => {
    const { parseTransaction } = await import('viem');
    const { default: Web3Network } = await import('../network/lib/Web3Network.js');
    const { default: bsc } = await import('../network/bsc.js');
    const network = new Web3Network(bsc);
    let native = 1000000n;
    const client = (network as any).client;
    client.getChainId = async () => 56;
    client.getTransactionCount = async () => 0;
    client.estimateGas = async () => 21000n;
    network.getGasPrice = async () => 2n;
    network.getAssetBalance = async (_address, asset) => ({
        asset, decimals: 18, baseUnits: String(asset === 'BNB' ? native : 1234567890123456789n), amount: 'unused'
    });
    const from = { address: '0x1111111111111111111111111111111111111111', privateKey: `0x${'1'.repeat(64)}` };
    const nativeResult = await network.prepareTransfer(from, from.address, 'max', 'BNB');
    assert.equal(nativeResult.amountBaseUnits, '958000');
    let signed: any = parseTransaction(nativeResult.rawTransaction as `0x${string}`);
    assert.equal(signed.value + signed.gas * signed.gasPrice, native);
    const tokenResult = await network.prepareTransfer(from, from.address, 'max', 'USDT');
    assert.equal(tokenResult.amountBaseUnits, '1234567890123456789');
    signed = parseTransaction(tokenResult.rawTransaction as `0x${string}`);
    assert.ok(signed.data.endsWith(1234567890123456789n.toString(16).padStart(64, '0')));
    native = 42000n;
    await assert.rejects(network.prepareTransfer(from, from.address, 'max', 'BNB'), /Insufficient/);
    native = 0n;
    await assert.rejects(network.prepareTransfer(from, from.address, 'max', 'USDT'), /Insufficient/);
});

test('Optimism fees include the L1 data fee with headroom, priced at the whole balance for max', async () => {
    const { parseTransaction } = await import('viem');
    const { default: op } = await import('../network/op.js');
    const { walletConfig } = await import('../config.js');
    const network = new Web3Network(op);
    const native = 10n ** 15n;
    const client = (network as any).client;
    client.getChainId = async () => 10;
    client.getTransactionCount = async () => 0;
    client.estimateGas = async () => 21000n;
    const priced: any[] = [];
    client.readContract = async (call: any) => { priced.push(call); return 1000n; };
    network.getGasPrice = async () => 2n;
    network.getAssetBalance = async (_address, asset) => ({ asset, decimals: 18, baseUnits: String(asset === 'ETH' ? native : 5n), amount: 'unused' });
    const l1 = 1000n * BigInt(100 + walletConfig.evm.l1FeeMarginPercent) / 100n;
    const from = { address: '0x1111111111111111111111111111111111111111', privateKey: `0x${'1'.repeat(64)}` };
    const result = await network.prepareTransfer(from, from.address, 'max', 'ETH');
    assert.equal(BigInt(result.fee.baseUnits), 21000n * 2n + l1);
    const signed: any = parseTransaction(result.rawTransaction as `0x${string}`);
    assert.equal(signed.value + BigInt(result.fee.baseUnits), native);
    assert.equal(priced[0].address, '0x420000000000000000000000000000000000000F');
    assert.equal(parseTransaction(priced[0].args[0]).value, native);
    const token = await network.estimateTransfer(from.address, from.address, '0.000000000000000001', 'USDT');
    assert.equal(BigInt(token.fee.baseUnits), 21000n * 2n + l1);
});

test('an EVM transaction is superseded only once a finalized transaction used its nonce', async () => {
    const { privateKeyToAccount } = await import('viem/accounts');
    const { default: bsc } = await import('../network/bsc.js');
    const network = new Web3Network(bsc);
    const privateKey = `0x${'1'.repeat(64)}` as const;
    const sender = privateKeyToAccount(privateKey).address;
    let finalized = 3;
    const client = (network as any).client;
    client.getChainId = async () => 56;
    client.estimateGas = async () => 21000n;
    client.getTransactionCount = async ({ address, blockTag }: { address: string; blockTag: string }) => {
        if (blockTag === 'pending') return 3;
        assert.equal(blockTag, 'finalized');
        assert.equal(address, sender);
        return finalized;
    };
    network.getGasPrice = async () => 2n;
    network.getAssetBalance = async (_address, asset) => ({ asset, decimals: 18, baseUnits: '1000000000000000000', amount: '1' });
    const { rawTransaction } = await network.prepareTransfer({ address: sender, privateKey }, sender, '0.1', 'BNB');
    assert.equal(await network.superseded(rawTransaction), false);
    finalized = 4;
    assert.equal(await network.superseded(rawTransaction), true);
});

test('a transfer whose nonce a finalized transaction used fails and stops blocking the network', async () => {
    const f = await fixture('evm');
    try {
        f.state.failBroadcast = true;
        await assert.rejects(f.service().send(request), { code: 'BROADCAST_UNKNOWN' });
        await assert.rejects(f.service().send({ ...request, requestId: 'next' }), { code: 'BROADCAST_UNKNOWN' });
        f.state.superseded = true;
        assert.equal((await f.service().track(request.requestId)).status, 'failed');
        await assert.rejects(f.service().send(request), { code: 'TRANSFER_FAILED', message: REPLACED_MESSAGE });
        f.state.failBroadcast = false;
        assert.equal((await f.service().send({ ...request, requestId: 'next' })).status, 'confirmed');
        assert.equal(f.state.broadcasts.length, 2);
    } finally { await f.close(); }
});

test('a superseded nonce is not given up while the transaction itself turns up', async () => {
    const f = await fixture('evm');
    try {
        f.state.failBroadcast = true;
        await assert.rejects(f.service().send(request), { code: 'BROADCAST_UNKNOWN' });
        f.state.superseded = true;
        f.state.statuses = ['not_found', 'confirmed'];
        assert.equal((await f.service().track(request.requestId)).status, 'confirmed');
    } finally { await f.close(); }
});

test('Bitcoin max spends all inputs with one output and subtracts the fee', async () => {
    const bitcoin = await import('bitcoinjs-lib');
    const network = new BitcoinNetwork(btc);
    const from = await network.createAccount();
    const previous = [100000, 200000].map((value, index) => {
        const tx = new bitcoin.Transaction();
        tx.addInput(Buffer.alloc(32, index + 1), 0);
        tx.addOutput(bitcoin.address.toOutputScript(from.address), BigInt(value));
        return tx;
    });
    network.getUTXOs = async () => previous.map(tx => ({ txid: tx.getId(), vout: 0, value: Number(tx.outs[0].value) }));
    network.getTransaction = async id => previous.find(tx => tx.getId() === id)!.toHex();
    const result = await network.prepareTransfer(from, FROM, 'max', 'BTC', { feeRate: 2 });
    const tx = bitcoin.Transaction.fromHex(result.rawTransaction);
    assert.equal(tx.ins.length, 2);
    assert.equal(tx.outs.length, 1);
    assert.equal(tx.outs[0].value, BigInt(300000 - network.estimateTxSize(2, [bitcoin.address.toOutputScript(FROM)]) * 2));
    assert.equal(BigInt(result.amountBaseUnits) + BigInt(result.fee.baseUnits), 300000n);
    const resolved = await network.prepareTransfer(from, FROM, result.amount, 'BTC', { feeRate: 2, maxFeeBaseUnits: result.fee.baseUnits });
    assert.equal(resolved.rawTransaction, result.rawTransaction);
    network.getUTXOs = async () => [];
    await assert.rejects(network.prepareTransfer(from, FROM, 'max', 'BTC'), /Insufficient/);
});

test('read-only tracking reconciles every pending state without another signature or broadcast', async () => {
    const f = await fixture();
    try {
        await f.service().send(request);
        for (const state of ['prepared', 'broadcasting', 'submitted', 'broadcast_unknown']) {
            const stored = await f.db.get('sendRequest', request.requestId);
            await f.db.set('sendRequest', request.requestId, { ...stored, state });
            await f.db.flush();
            f.state.status = 'not_found';
            const result = await f.service().track(request.requestId);
            assert.equal(result.status, state === 'prepared' ? 'prepared' : 'broadcast_unknown');
            assert.equal('rawTransaction' in result, false);
            f.state.status = 'confirmed';
            assert.equal((await f.service().track(request.requestId)).status, 'confirmed');
        }
        assert.equal(f.state.signs, 1);
        assert.equal(f.state.broadcasts.length, 1);
        await assert.rejects(f.service().track('missing'), { code: 'INVALID_ARGUMENT' });
        await assert.rejects(f.service().track('__proto__'), { code: 'INVALID_ARGUMENT' });
    } finally { await f.close(); }
});

test('read-only tracking retains the saved state when the provider cannot be reached', async () => {
    const f = await fixture();
    try {
        await f.service().send(request);
        f.state.failStatus = true;
        await assert.rejects(f.service().track(request.requestId), { code: 'NETWORK_ERROR' });
        assert.equal((await f.service().list())[0].status, 'submitted');
        assert.equal(f.state.broadcasts.length, 1);
    } finally { await f.close(); }
});

test('EVM estimation uses no signing key and a higher fee stops signing at the confirmed limit', async () => {
    const { keccak256 } = await import('viem');
    const { default: Web3Network } = await import('../network/lib/Web3Network.js');
    const { default: bsc } = await import('../network/bsc.js');
    const network = new Web3Network(bsc);
    const address = '0x1111111111111111111111111111111111111111';
    let gasPrice = 2n;
    const client = (network as any).client;
    client.getChainId = async () => 56;
    client.getTransactionCount = async () => 0;
    client.estimateGas = async () => 21000n;
    network.getGasPrice = async () => gasPrice;
    network.getAssetBalance = async (_address, asset) => ({ asset, decimals: 18, baseUnits: '1000000000000000000', amount: '1' });
    for (const asset of ['BNB', 'USDT']) {
        const quote = await network.estimateTransfer(address, address, '0.1', asset);
        assert.equal('rawTransaction' in quote, false);
        gasPrice *= 2n;
        const account = { address, get privateKey(): string { throw new Error('Signing key was accessed'); } };
        await assert.rejects(network.prepareTransfer(account, address, '0.1', asset, { maxFeeBaseUnits: quote.fee.baseUnits }), /confirmed limit/);
        gasPrice /= 2n;
        const prepared = await network.prepareTransfer({ address, privateKey: `0x${'1'.repeat(64)}` }, address, '0.1', asset, { maxFeeBaseUnits: quote.fee.baseUnits });
        const { rawTransaction, transactionHash, ...actual } = prepared;
        assert.deepEqual(actual, quote);
        assert.equal(keccak256(rawTransaction as `0x${string}`), transactionHash);
    }
});

test('Bitcoin estimation matches the signed transfer and enforces the fee cap before reading the key', async () => {
    const bitcoin = await import('bitcoinjs-lib');
    const network = new BitcoinNetwork(btc);
    const from = await network.createAccount();
    const previous = new bitcoin.Transaction();
    previous.addInput(Buffer.alloc(32, 1), 0);
    previous.addOutput(bitcoin.address.toOutputScript(from.address), 100000n);
    network.getUTXOs = async () => [{ txid: previous.getId(), vout: 0, value: 100000 }];
    network.getTransaction = async () => previous.toHex();
    const quote = await network.estimateTransfer(from.address, FROM, '0.0001', 'BTC', { feeRate: 2 });
    assert.equal('rawTransaction' in quote, false);
    const guarded = { address: from.address, get privateKey(): string { throw new Error('Signing key was accessed'); } };
    await assert.rejects(network.prepareTransfer(guarded, FROM, '0.0001', 'BTC', { feeRate: 3, maxFeeBaseUnits: quote.fee.baseUnits }), /confirmed limit/);
    const { rawTransaction, transactionHash, ...actual } = await network.prepareTransfer(from, FROM, '0.0001', 'BTC', { feeRate: 2, maxFeeBaseUnits: quote.fee.baseUnits });
    assert.deepEqual(actual, quote);
    assert.equal(bitcoin.Transaction.fromHex(rawTransaction).getId(), transactionHash);
});

test('Bitcoin transfers accept a Taproot destination and pay its witness v1 script', async () => {
    const taproot = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';
    const network = new BitcoinNetwork(btc);
    assert.equal(network.validateAddress(taproot), true);
    const from = await network.createAccount();
    const previous = new bitcoin.Transaction();
    previous.addInput(Buffer.alloc(32, 1), 0);
    previous.addOutput(bitcoin.address.toOutputScript(from.address), 100000n);
    network.getUTXOs = async () => [{ txid: previous.getId(), vout: 0, value: 100000 }];
    network.getTransaction = async () => previous.toHex();
    const segwit = await network.estimateTransfer(from.address, FROM, '0.0001', 'BTC', { feeRate: 2 });
    const quote = await network.estimateTransfer(from.address, taproot, '0.0001', 'BTC', { feeRate: 2 });
    assert.equal(BigInt(quote.fee.baseUnits) - BigInt(segwit.fee.baseUnits), 12n * 2n);
    const { rawTransaction } = await network.prepareTransfer(from, taproot, '0.0001', 'BTC', { feeRate: 2 });
    const script = Buffer.from(bitcoin.Transaction.fromHex(rawTransaction).outs[0].script);
    assert.equal(script.length, 34);
    assert.equal(script.subarray(0, 2).toString('hex'), '5120');
    assert.equal(bitcoin.address.fromOutputScript(script), taproot);
});

test('EVM status maps missing receipts and transactions without swallowing RPC failures', async () => {
    const { TransactionNotFoundError, TransactionReceiptNotFoundError } = await import('viem');
    const { default: Web3Network } = await import('../network/lib/Web3Network.js');
    const { default: bsc } = await import('../network/bsc.js');
    const network = new Web3Network(bsc);
    const client = (network as any).client;
    const hash = `0x${'1'.repeat(64)}` as const;
    client.getTransactionReceipt = async () => { throw new TransactionReceiptNotFoundError({ hash }); };
    client.getTransaction = async () => { throw new TransactionNotFoundError({ hash }); };
    assert.equal((await network.getTransactionStatus(hash)).state, 'not_found');
    client.getTransaction = async () => ({ hash });
    assert.equal((await network.getTransactionStatus(hash)).state, 'submitted');
    const failure = new Error('RPC unavailable');
    client.getTransactionReceipt = async () => { throw failure; };
    await assert.rejects(network.getTransactionStatus(hash), error => error === failure);
});

test('bitcoin recent transfers list the latest in and out, paging only when more are needed', async () => {
    const network = new BitcoinNetwork(btc);
    const own = Buffer.from(bitcoin.address.toOutputScript(FROM)).toString('hex');
    const sender = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
    const other = Buffer.from(bitcoin.address.toOutputScript(sender)).toString('hex');
    const output = (script: string, value: number) => ({ scriptpubkey: script, ...(script === other ? { scriptpubkey_address: sender } : {}), value });
    const tx = (txid: string, inputs: string[], outputs: Array<[string, number]>, blockTime?: number) => ({
        txid, vin: inputs.map(script => ({ is_coinbase: script === 'coinbase', prevout: script === 'coinbase' ? null : output(script, 1) })),
        vout: outputs.map(([script, value]) => output(script, value)),
        status: blockTime ? { confirmed: true, block_time: blockTime } : { confirmed: false }
    });
    const pages: Record<string, unknown[]> = {
        [`/address/${FROM}/txs`]: [
            tx('mempool', [other], [[own, 20_000], [other, 5]]),
            tx('sent', [own], [[other, 1_000], [own, 50_000]], 1_700_000_300),
            ...Array.from({ length: 24 }, (_, index) => tx(`confirmed-${index}`, [other], [[own, 1], [own, 2]], 1_700_000_200))
        ],
        [`/address/${FROM}/txs/chain/confirmed-23`]: [
            tx('self', [own], [[own, 700]], 1_600_000_100),
            tx('coinbase', ['coinbase'], [[own, 625_000_000]], 1_600_000_000),
            tx('unrelated', [other], [[other, 9]], 1_600_000_000)
        ]
    };
    const requested: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url: string | URL | Request) => {
        const route = String(url).slice(btc.url.length);
        requested.push(route);
        assert.ok(route in pages, `Unexpected request ${route}`);
        return new Response(JSON.stringify(pages[route]));
    };
    try {
        const first = await network.recentTransfers(FROM, 3);
        assert.deepEqual(first.transfers.slice(0, 3), [
            { id: 'mempool', hash: 'mempool', direction: 'in', counterparty: sender, asset: 'BTC', amount: '0.0002', state: 'pending' },
            { id: 'sent', hash: 'sent', direction: 'out', counterparty: sender, asset: 'BTC', amount: '0.00001', timestamp: new Date(1_700_000_300_000).toISOString(), state: 'confirmed' },
            { id: 'confirmed-0', hash: 'confirmed-0', direction: 'in', counterparty: sender, asset: 'BTC', amount: '0.00000003', timestamp: new Date(1_700_000_200_000).toISOString(), state: 'confirmed' }
        ]);
        // Everything read is kept, since a later scan resumes after the newest confirmed transaction.
        assert.equal(first.transfers.length, 26);
        assert.equal(first.cursor, 'sent');
        assert.deepEqual(requested, [`/address/${FROM}/txs`]);

        requested.length = 0;
        const all = await network.recentTransfers(FROM, 50);
        assert.deepEqual(requested, Object.keys(pages));
        assert.equal(all.transfers.length, 28);
        assert.deepEqual(all.transfers.slice(-2), [
            { id: 'self', hash: 'self', direction: 'out', counterparty: FROM, asset: 'BTC', amount: '0.000007', timestamp: new Date(1_600_000_100_000).toISOString(), state: 'confirmed' },
            { id: 'coinbase', hash: 'coinbase', direction: 'in', counterparty: 'coinbase', asset: 'BTC', amount: '6.25', timestamp: new Date(1_600_000_000_000).toISOString(), state: 'confirmed' }
        ]);

        requested.length = 0;
        assert.deepEqual((await network.recentTransfers(FROM, 1, 'confirmed-1')).transfers.map(tx => tx.id), ['mempool', 'sent', 'confirmed-0']);
        assert.deepEqual(await network.recentTransfers(FROM, 1, 'sent'), { transfers: [first.transfers[0]], cursor: 'sent' });
        assert.deepEqual(requested, [`/address/${FROM}/txs`, `/address/${FROM}/txs`]);
    } finally { globalThis.fetch = realFetch; }
});

test('evm recent token transfers scan the newest blocks first and stop once enough are found', async () => {
    const owner = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
    const other = '0x1111111111111111111111111111111111111111';
    const token = '0x2222222222222222222222222222222222222222';
    const plugin = {
        id: 'fixture', family: 'evm', name: 'Fixture', url: 'https://main.invalid', nativeToken: 'ETH', explorer: 'https://explorer.invalid/tx/',
        tokens: { USDT: { address: token } }, history: { url: 'https://logs.invalid', blockRange: 100, lookbackBlocks: 1_000, catchUpBlocks: 500 }, NetworkClass: Web3Network
    } as NetworkPlugin;
    const topic = (address: string) => pad(address.toLowerCase() as `0x${string}`);
    const log = (block: number, index: number, from: string, to: string, value: bigint, timestamp: number | null = 1_700_000_000 + block) => ({
        address: token, topics: [TRANSFER_TOPIC, topic(from), topic(to)], data: pad(toHex(value)),
        blockNumber: toHex(block), blockHash: pad(toHex(block)), transactionHash: pad(toHex(block * 100 + index)), transactionIndex: '0x0',
        logIndex: toHex(index), removed: false, ...(timestamp === null ? {} : { blockTimestamp: toHex(timestamp) })
    });
    const chain = [
        log(950, 1, other, owner, 1_500_000n),
        log(940, 0, owner, owner, 2_000_000n),
        log(899, 3, owner, other, 250_000n, null),
        log(851, 0, other, owner, 1n, 0),
        log(100, 0, other, owner, 7n)
    ];
    const queries: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url: string | URL | Request, init?: RequestInit) => {
        assert.equal(new URL(String(url)).host, 'logs.invalid');
        const { id, method, params } = JSON.parse(String(init!.body));
        const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
        if (method === 'eth_blockNumber') return reply(toHex(1_000));
        if (method === 'eth_call') return reply(pad(toHex(6)));
        if (method === 'eth_getBlockByNumber') return reply({ number: params[0], timestamp: toHex(1_600_000_000), hash: pad(params[0]), transactions: [] });
        assert.equal(method, 'eth_getLogs');
        const [{ fromBlock, toBlock, topics }] = params;
        queries.push(`${Number(fromBlock)}-${toBlock === 'latest' ? toBlock : Number(toBlock)} ${topics[1] ? 'out' : 'in'}`);
        const last = toBlock === 'latest' ? 1_000 : Number(toBlock);
        return reply(chain.filter(entry => Number(entry.blockNumber) >= Number(fromBlock) && Number(entry.blockNumber) <= last &&
            (topics[1] ? entry.topics[1] === topics[1] : entry.topics[2] === topics[2])));
    };
    try {
        const scan = await new Web3Network(plugin).recentTransfers!(owner, 3);
        // The newest chunk ends at the node's own head, so a node behind the one that reported 1000 still answers.
        assert.deepEqual(queries, ['951-latest in', '951-latest out', '851-950 in', '851-950 out']);
        assert.deepEqual(scan, {
            transfers: [
                { id: `${pad(toHex(95_001))}:1`, hash: pad(toHex(95_001)), direction: 'in', counterparty: other, asset: 'USDT', amount: '1.5', timestamp: new Date((1_700_000_950) * 1000).toISOString(), state: 'confirmed' },
                { id: `${pad(toHex(94_000))}:0`, hash: pad(toHex(94_000)), direction: 'out', counterparty: owner, asset: 'USDT', amount: '2', timestamp: new Date((1_700_000_940) * 1000).toISOString(), state: 'confirmed' },
                { id: `${pad(toHex(89_903))}:3`, hash: pad(toHex(89_903)), direction: 'out', counterparty: other, asset: 'USDT', amount: '0.25', timestamp: new Date(1_600_000_000_000).toISOString(), state: 'confirmed' },
                { id: `${pad(toHex(85_100))}:0`, hash: pad(toHex(85_100)), direction: 'in', counterparty: other, asset: 'USDT', amount: '0.000001', timestamp: new Date(1_600_000_000_000).toISOString(), state: 'confirmed' }
            ],
            // The newest chunk is read again on every scan, so the next one resumes below it.
            cursor: '950'
        });

        const scanned = async (cursor: string | undefined, lookbackBlocks = 1_000) => {
            queries.length = 0;
            const result = await new Web3Network({ ...plugin, history: { ...plugin.history!, lookbackBlocks } }).recentTransfers!(owner, 1, cursor);
            return { queries: [...queries], ids: result.transfers.map(tx => Number(BigInt(tx.hash))), cursor: result.cursor };
        };
        // A cursor asks for everything after it, past the limit.
        assert.deepEqual(await scanned('900'), { queries: ['951-latest in', '951-latest out', '901-950 in', '901-950 out'], ids: [95_001, 94_000], cursor: '950' });
        assert.deepEqual(await scanned('960'), { queries: ['951-latest in', '951-latest out'], ids: [], cursor: '950' });
        // Catching up reaches past a first scan's lookback, reading ranges at once.
        const caughtUp = await scanned('600', 120);
        assert.deepEqual([caughtUp.queries.slice(0, 2), caughtUp.queries.slice(2).sort(), caughtUp.ids, caughtUp.cursor], [
            ['951-latest in', '951-latest out'],
            ['601-650 in', '601-650 out', '651-750 in', '651-750 out', '751-850 in', '751-850 out', '851-950 in', '851-950 out'],
            [95_001, 94_000, 89_903, 85_100], '950'
        ]);
        // One beyond catch-up reach scans as if there were none, back to the lookback.
        assert.deepEqual(await scanned('10', 120), { queries: ['951-latest in', '951-latest out', '881-950 in', '881-950 out'], ids: [95_001, 94_000, 89_903], cursor: '950' });
        await assert.rejects(new Web3Network(plugin).recentTransfers!(owner, 1, 'block-9'), /Invalid transfer cursor/);
        assert.equal(new Web3Network({ ...plugin, history: undefined }).recentTransfers, undefined);
    } finally { globalThis.fetch = realFetch; }
});
