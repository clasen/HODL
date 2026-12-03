import Web3Network from './lib/Web3Network.js';
import type { NetworkPlugin } from './types.js';

const optimism = {
    NetworkClass: Web3Network,
    id: 'op',
    family: 'evm',
    chainId: 10,
    name: '[OP] Optimism',
    storageName: '[ERC-20] Optimism',
    explorer: 'https://optimistic.etherscan.io/tx/',
    url: 'https://mainnet.optimism.io',
    nativeToken: 'ETH',
    l1FeeOracle: '0x420000000000000000000000000000000000000F',
    history: {
        blockRange: 10_000,
        lookbackBlocks: 100_000,
        catchUpBlocks: 200_000
    },
    tokens: {
        'USDT': {
            address: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58',
        }
    },
} satisfies NetworkPlugin;

export default optimism;
