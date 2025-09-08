#!/usr/bin/env node
import 'dotenv/config';
import prompts from 'prompts';
import { decodeAddress } from '@polkadot/util-crypto';
import { ApiPromise } from '@polkadot/api';
import { connect, getActiveEra, getValidatorUnpaidRewards, MAX_ERA } from './core';

function readFlag(name: string): string | undefined {
    const idx = process.argv.findIndex((a) => a === `--${name}`);
    if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
    const pref = `--${name}=`;
    const withEq = process.argv.find((a) => a.startsWith(pref));
    return withEq ? withEq.slice(pref.length) : undefined;
}

function readWsFromEnv(): string | undefined {
    return process.env.WS_URL?.trim();
}

const NETWORK_ENDPOINTS = {
    mainnet: 'wss://mainnet3.creditcoin.network/ws',
    testnet: 'wss://rpc.cc3-testnet.creditcoin.network/ws'
} as const;

async function selectWsUrl(): Promise<string> {
    const { network } = await prompts({
        type: 'select',
        name: 'network',
        message: 'Select network',
        choices: [
            { title: 'Mainnet', value: 'mainnet' },
            { title: 'Testnet', value: 'testnet' },
            { title: 'Custom', value: 'custom' }
        ],
        initial: 0
    });

    if (network === 'mainnet') return NETWORK_ENDPOINTS.mainnet;
    if (network === 'testnet') return NETWORK_ENDPOINTS.testnet;

    const customInitial = readWsFromEnv() ?? 'wss://mainnet3.creditcoin.network/ws';
    const { ws } = await prompts({
        type: 'text',
        name: 'ws',
        message: 'Enter the node WebSocket endpoint:',
        initial: customInitial,
        validate: (v: string) =>
            /^wss?:\/\//.test(v) ? true : 'Must start with ws:// or wss://'
    });
    return ws;
}

async function main() {
    const stashFlag = readFlag('stash');

    const wsUrl = await selectWsUrl();

    const validatorStash =
        stashFlag ??
        (await prompts({
            type: 'text',
            name: 'validatorStash',
            message: 'Enter the validator stash (SS58 address):',
            validate: (v: string) => {
                try { decodeAddress(v); return true; } catch { return 'Invalid SS58 address'; }
            }
        })).validatorStash;

    if (!wsUrl || !validatorStash) {
        console.error('Missing required inputs.');
        process.exit(1);
    }

    let api: ApiPromise | undefined;
    try {
        // Pass the selected wsUrl into your connect helper
        api = await connect(wsUrl);

        const activeEra = await getActiveEra(api);
        const unpaid = await getValidatorUnpaidRewards(api, validatorStash, activeEra);

        if (unpaid.length === 0) {
            console.log(`No unpaid eras for ${validatorStash} (looked back ${Math.min(MAX_ERA, activeEra)} eras).`);
            return;
        }

        const rows = unpaid.map((u) => ({
            era: u.era,
            points: u.points,
            pagesClaimed: u.claimedPages.join(',') || '—',
            pagesToClaim: u.pagesToClaim,
            totalPages: u.totalPages
        }));
        console.table(rows);
    } catch (err) {
        console.error(err);
        process.exitCode = 1;
    } finally {
        if (api) await api.disconnect();
    }
}

main().then(() => {
    process.exit();
}).catch(err => {
    console.error(err);
    process.exit(1);
});
