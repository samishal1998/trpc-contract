#!/usr/bin/env node
import { writeFileSync } from 'node:fs';

import { generateContractSource } from './generate';

const HELP = `trpc-contract — contract tools for tRPC v11

Usage:
  trpc-contract generate <routerFile> [options]

Options:
  --router <name>      Only this exported router (default: every router found)
  --flatten            Inline project-source schema declarations instead of
                       importing them
  --allow <pattern>    Flatten-mode allow list: keep imports whose module
                       specifier matches (exact, or trailing '*' wildcard).
                       Repeatable, or comma-separated. e.g.
                       --allow '@prisma/client' --allow '~/generated/*'
  --out <file>         Write the contract here (default: stdout)
  --tsconfig <path>    Explicit tsconfig (default: nearest tsconfig.json)
  --package <name>     Import specifier for defineContract (default: trpc-contract)
  -h, --help           Show this help
`;

function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

function main(argv: string[]): void {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write(HELP);
    return;
  }
  const [command, ...rest] = argv;
  if (command !== 'generate') fail(`unknown command '${command}'\n\n${HELP}`);

  let file: string | undefined;
  let routerName: string | undefined;
  let flatten = false;
  let out: string | undefined;
  let tsconfigPath: string | undefined;
  let packageName: string | undefined;
  const allowImports: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const next = (): string => {
      const value = rest[++i];
      if (value === undefined) fail(`${arg} needs a value`);
      return value;
    };
    if (arg === '--router') routerName = next();
    else if (arg === '--flatten') flatten = true;
    else if (arg === '--allow') allowImports.push(...next().split(','));
    else if (arg === '--out') out = next();
    else if (arg === '--tsconfig') tsconfigPath = next();
    else if (arg === '--package') packageName = next();
    else if (arg?.startsWith('-')) fail(`unknown option '${arg}'`);
    else if (file) fail('only one router file at a time');
    else file = arg;
  }
  if (!file) fail('missing <routerFile>');

  const result = generateContractSource({
    file,
    routerName,
    flatten,
    allowImports,
    tsconfigPath,
    packageName,
  });

  for (const proc of result.procedures) {
    process.stderr.write(
      `  ${proc.path}  ${proc.kind}  input: ${proc.inputLib}  output: ${proc.outputLib}\n`,
    );
  }
  for (const warning of result.warnings) {
    process.stderr.write(`warning: ${warning}\n`);
  }

  if (out) {
    writeFileSync(out, result.code);
    process.stderr.write(`wrote ${out}\n`);
  } else {
    process.stdout.write(result.code);
  }
}

main(process.argv.slice(2));
