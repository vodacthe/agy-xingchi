#!/usr/bin/env node
// Thin entry point so `agy-beeknoee <cmd>` === `agy-xingchi beeknoee <cmd>`.
import { runCli } from './agy-xingchi.mjs';

try {
  await runCli(['beeknoee', ...process.argv.slice(2)]);
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
