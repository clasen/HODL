import {
    AgentError, NetworkRegistry, byRecentUse, clearSensitiveData, recentTransferRows, routeForNetwork, sentTransfers, showError, swapMenu, type AccountDetails, type BaseNetworkContract, type Cell, type ContactsPort,
    type HostAction, type NetworkPlugin, type NetworkUsage, type NewAccount, type RecentTransfers, type SentTransfer, type SessionCapabilities, type TransferDraft,
    type TransferPort, type TransferResult, type Ui, type WalletSession
} from 'hodl-wallet/browser';
import { webConfig } from '../config.mjs';
import { parseHodlFile, type HodlFile } from './hodl-file.js';
import type { DomTerminal } from './terminal/terminal.js';
import { VaultError, userMessage } from './vault-error.js';
import type { BrowserWallet, PublicWallet } from './wallet.js';
import type { TransferReview } from './transfers.js';

const vault = webConfig.vault;
const broadcastNotice = 'Broadcast started. Locking or closing this page will not cancel the transfer.';

function download(text: string, fileName: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * The browser vault as a wallet session. A wallet that does not exist yet stays pending, holding the password
 * the user chose, until the first account is created or imported; only then is the vault written.
 */
export class BrowserSession implements WalletSession {
    readonly capabilities: SessionCapabilities = { replaceAccount: false, balanceHistory: false, switchNetworkFirst: true };
    readonly transfers: TransferPort;
    readonly contacts: ContactsPort;

    private readonly registry = new NetworkRegistry();
    private password: string | undefined;
    private snapshot: PublicWallet | undefined;
    private usage: NetworkUsage = {};
    private selected!: NetworkPlugin;
    private instance!: BaseNetworkContract;
    private review: { value: TransferReview; draft: TransferDraft } | undefined;

    constructor(
        private readonly wallet: BrowserWallet,
        private readonly terminal: DomTerminal,
        private readonly onNetwork: (name: string) => void,
        opened: { snapshot: PublicWallet } | { password: string }
    ) {
        if ('snapshot' in opened) this.snapshot = opened.snapshot;
        else this.password = opened.password;
        this.transfers = this.transferPort();
        this.contacts = {
            list: () => this.wallet.contacts(this.selected.id),
            get: address => this.wallet.contactName(this.selected.id, address),
            set: (address, name) => this.wallet.saveContact(this.selected.id, address, name),
            delete: address => this.wallet.deleteContact(this.selected.id, address),
            clear: () => this.wallet.clearContacts(this.selected.id)
        };
    }

    /** No vault exists yet; it is written when the first account is created or imported. */
    get isNew(): boolean { return this.snapshot === undefined; }

    get plugin(): NetworkPlugin { return this.selected; }
    get network(): BaseNetworkContract { return this.instance; }

    async start(): Promise<void> {
        if (this.snapshot) this.usage = await this.wallet.networkUsage();
        this.setSelected(this.networks()[0]);
    }

    /** Most recently used first. */
    networks(): NetworkPlugin[] {
        if (!this.snapshot) return this.registry.list();
        return byRecentUse(this.snapshot.networks.map(network => this.registry.get(network.id)), this.usage);
    }

    /** Remembers the choice in the vault, so the wallet opens on the network used last. */
    async selectNetwork(plugin: NetworkPlugin): Promise<void> {
        if (this.snapshot) this.usage = await this.wallet.useNetwork(plugin.id);
        this.setSelected(plugin);
    }

    private setSelected(plugin: NetworkPlugin): void {
        this.selected = plugin;
        this.instance = new plugin.NetworkClass(plugin);
        this.instance.name = plugin.name;
        this.review = undefined;
        this.onNetwork(plugin.name);
    }

    async hasAccount(): Promise<boolean> {
        return this.snapshot !== undefined && this.snapshot.networks.some(network => network.id === this.selected.id);
    }

    async address(): Promise<string> {
        const address = await this.wallet.address(this.selected.id);
        if (!address) throw new VaultError('This wallet has no account for the selected network.');
        return address;
    }

    async hasMnemonic(): Promise<boolean> {
        return this.snapshot?.kind === 'mnemonic';
    }

    /** Opens the vault behind a spinner: deriving its key takes a moment. */
    private async protect<T>(text: string, work: () => Promise<T>): Promise<T> {
        const spinner = this.terminal.spinner(text);
        try {
            return await work();
        } finally {
            spinner.stop();
        }
    }

    private async opened(snapshot: PublicWallet): Promise<void> {
        this.snapshot = snapshot;
        this.password = undefined;
        this.usage = await this.wallet.networkUsage();
        if (!(await this.hasAccount())) this.setSelected(this.networks()[0]);
    }

    private pendingPassword(): string {
        if (this.password === undefined) throw new VaultError('This wallet already has its accounts.');
        return this.password;
    }

    async createAccount(kind: NewAccount): Promise<void> {
        const password = this.pendingPassword();
        if (kind === 12 || kind === 24) {
            await this.opened(await this.protect('Protecting your wallet on this device…', () => this.wallet.create(vault.defaultName, password, kind)));
        } else if (kind === 'random') {
            const account = await this.instance.createAccount();
            try {
                await this.opened(await this.protect('Protecting your wallet on this device…',
                    () => this.wallet.importPrivateKey(vault.defaultName, password, this.selected.family, account.privateKey)));
            } finally { clearSensitiveData(account); }
        } else {
            throw new VaultError('This wallet has no recovery phrase to reuse.');
        }
    }

    /** Imports write the pending wallet, or replace the open one keeping its password. */
    async importMnemonic(mnemonic: string): Promise<void> {
        const password = this.password;
        await this.opened(await this.protect('Protecting your wallet on this device…', () => this.wallet.importMnemonic(vault.defaultName, password, mnemonic)));
    }

    async importPrivateKey(privateKey: string): Promise<void> {
        const password = this.password;
        await this.opened(await this.protect('Protecting your wallet on this device…',
            () => this.wallet.importPrivateKey(vault.defaultName, password, this.selected.family, privateKey)));
    }

    accountDetails(): Promise<AccountDetails | null> {
        return this.wallet.accountDetails(this.selected.id);
    }

    async tokenBalances(): Promise<Array<[string, string]>> {
        const rows = await this.wallet.balances(this.selected.id);
        if (rows.some(row => !row.balance)) throw new VaultError('Balance unavailable. Check your connection or try again.');
        if (rows.some(row => row.error)) this.terminal.print('Refresh failed. Showing cached balances that may be outdated.');
        return rows.map(row => [row.asset, row.balance!.amount]);
    }

    async sentTransfers(): Promise<SentTransfer[]> {
        const address = await this.address();
        const history = await this.wallet.transferHistory(true, this.selected.id);
        const failed = history.find(entry => entry.error);
        if (failed) this.terminal.print(`Could not update every transfer: ${failed.error}`);
        const contacts = new Map((await this.contacts.list()).map(contact => [contact.address, contact.name]));
        return sentTransfers(this.selected, address, await this.wallet.recordedTransfers(this.selected.id, address), history,
            async recipient => contacts.get(recipient));
    }

    async recentTransfers(): Promise<RecentTransfers> {
        const { transfers, error } = await this.wallet.recentTransfers(this.selected.id);
        const contacts = new Map((await this.contacts.list()).map(contact => [contact.address, contact.name]));
        return { transfers: await recentTransferRows(this.selected, transfers, async address => contacts.get(address)), ...(error ? { error } : {}) };
    }

    importActions(): HostAction[] {
        return [{ name: 'Import HODL File', run: () => this.importHodlFile() }];
    }

    exportActions(): HostAction[] {
        return [{ name: 'Export HODL File', run: ui => this.exportHodlFile(ui) }];
    }

    menuActions(): HostAction[] {
        const route = routeForNetwork(this.selected.id);
        return route ? [{ name: 'Swap', run: ui => swapMenu(ui, this.wallet.swaps(route.id)) }] : [];
    }

    private async importHodlFile(): Promise<boolean> {
        const chosen = await this.terminal.chooseFile('HODL file:', '.hodl');
        if (!chosen) return false;
        if (chosen.size > vault.maxBytes) {
            showError(this.terminal, 'The HODL file exceeds the size limit.');
            return false;
        }
        let file: HodlFile;
        try {
            file = parseHodlFile(await chosen.text());
        } catch (error) {
            showError(this.terminal, userMessage(error));
            return false;
        }
        const password = await this.terminal.password({ message: 'Password:' });
        const pending = this.password;
        try {
            await this.opened(await this.protect('Opening the HODL file…',
                () => this.wallet.importHodlFile(vault.defaultName, pending, file, password)));
            return true;
        } catch (error) {
            showError(this.terminal, userMessage(error));
            return false;
        }
    }

    /** The CLI's export, sealed with the wallet password. Downloaded instead of written. */
    private async exportHodlFile(ui: Ui): Promise<void> {
        const address = await this.address();
        const name = await ui.input({
            message: 'Enter the name for the HODL file:',
            default: address.slice(-6).toUpperCase(),
            validate: input => input.trim() !== '' || 'Enter a file name.'
        });
        const password = await ui.password({ message: 'Password:' });
        const fileName = `${name.trim()}.HODL`;
        let text: string;
        try {
            text = await this.protect('Protecting the HODL file…', () => this.wallet.exportHodlFile(password));
        } catch (error) {
            showError(ui, 'Failed to export HODL file.', userMessage(error));
            return;
        }
        download(text, fileName);
        ui.table({ head: ['HODL File Exported'], tone: 'green', rows: [[`Download started: ${fileName}`]] });
    }

    private rows(review: TransferReview, saved: boolean): Cell[][] {
        return [
            ['Network', review.networkName],
            ['From', review.from],
            ['To', review.to],
            ['Amount', `${review.amount} ${review.asset}`],
            ['Maximum fee', `${review.fee.amount} ${review.fee.asset}`],
            ['Review expires', new Date(review.expiresAt).toLocaleTimeString('en-US')],
            ...(saved && review.transactionHash ? [['Saved transaction', review.transactionHash]] : [])
        ];
    }

    private transferPort(): TransferPort {
        return {
            pending: async () => (await this.wallet.unresolvedTransfers(this.selected.id)).map(transfer => ({
                requestId: transfer.requestId!, to: transfer.to, asset: transfer.asset, amount: transfer.amount, status: transfer.status
            })),
            preview: async ({ to, asset }) => this.wallet.previewTransfer(this.selected.id, to, asset),
            review: async (draft: TransferDraft, resume?: string) => {
                this.review = undefined;
                const review = resume
                    ? await this.wallet.reviewSavedTransfer(this.selected.id, resume)
                    : await this.wallet.estimateTransfer({ network: this.selected.id, to: draft.to, asset: draft.asset, amount: draft.amount });
                this.review = { value: review, draft: { ...draft } };
                return this.rows(review, resume !== undefined);
            },
            send: async (draft, requestId) => {
                const reviewed = this.review;
                this.review = undefined;
                // `max` was resolved to a concrete amount before the review; anything else must match what was reviewed.
                if (!reviewed || reviewed.draft.to !== draft.to || reviewed.draft.asset !== draft.asset ||
                    (draft.amount !== 'max' && reviewed.draft.amount !== draft.amount)) {
                    throw new VaultError('Review this transfer before confirming it.');
                }
                const outcome = await this.wallet.confirmTransfer(reviewed.value.id, () => { this.terminal.print(broadcastNotice); });
                if (outcome.warning) {
                    throw new AgentError('BROADCAST_UNKNOWN', outcome.warning, 5,
                        { requestId: outcome.transfer.requestId ?? requestId, transactionHash: outcome.transfer.transactionHash });
                }
                return outcome.transfer;
            },
            record: async (result: TransferResult, draft: TransferDraft): Promise<SentTransfer> => ({
                timestamp: new Date(), recipient: draft.to, contact: await this.contacts.get(draft.to), token: draft.asset,
                amount: result.amount, status: result.status, url: this.selected.explorer + result.transactionHash
            })
        };
    }
}
