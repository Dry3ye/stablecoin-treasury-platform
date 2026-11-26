import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const sourcePath = resolve(repoRoot, 'contracts/MockUSDC.sol');
const artifactPath = resolve(repoRoot, 'contracts/artifacts/MockUSDC.json');

const source = readFileSync(sourcePath, 'utf8');
const sourceSha256 = createHash('sha256').update(source).digest('hex');

const input = {
  language: 'Solidity',
  sources: {
    'MockUSDC.sol': {
      content: source,
    },
  },
  settings: {
    optimizer: {
      enabled: true,
      runs: 200,
    },
    evmVersion: 'cancun',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'],
      },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
  errors?: Array<{ severity: string; formattedMessage: string }>;
  contracts?: Record<string, Record<string, { abi: unknown[]; evm: { bytecode: { object: string }; deployedBytecode: { object: string } } }>>;
};

const fatalErrors = (output.errors ?? []).filter((e) => e.severity === 'error');
if (fatalErrors.length > 0) {
  throw new Error(`Solidity compilation failed:\n${fatalErrors.map((e) => e.formattedMessage).join('\n')}`);
}

const compiled = output.contracts?.['MockUSDC.sol']?.MockUSDC;
if (!compiled) {
  throw new Error('MockUSDC contract output missing from solc result');
}

const artifact = {
  contractName: 'MockUSDC',
  compilerVersion: solc.version(),
  sourceSha256,
  abi: compiled.abi,
  bytecode: `0x${compiled.evm.bytecode.object}`,
  deployedBytecode: `0x${compiled.evm.deployedBytecode.object}`,
};

mkdirSync(dirname(artifactPath), { recursive: true });
writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
console.log(`Compiled MockUSDC (${artifact.compilerVersion}) -> ${artifactPath}`);
