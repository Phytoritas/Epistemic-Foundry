#!/usr/bin/env node

const payloadCli = new URL("../dist/cli.mjs", import.meta.url);

try {
  const { main } = await import(payloadCli.href);
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`efoundry dispatcher failed to load payload CLI: ${error.message}`);
  process.exitCode = 1;
}
