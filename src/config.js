import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const RPC_DEFAULTS = {
  devnet: 'https://api.devnet.solana.com',
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
};

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function loadConfig() {
  const file = JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8'));
  return {
    ...file,
    dataDir: process.env.DATA_DIR || path.join(root, 'data'),
    port: Number(process.env.PORT || 3000),
    apiKey: process.env.COINGECKO_API_KEY || '',
    cluster: process.env.SOLANA_CLUSTER || 'devnet',
    rpcUrl: process.env.SOLANA_RPC_URL || RPC_DEFAULTS[process.env.SOLANA_CLUSTER || 'devnet'],
  };
}
