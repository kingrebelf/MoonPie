#!/usr/bin/env node
// The entry point of `moonpie-server` (`bin/moonpie-server` loads the built copy of this file). Everything else,
// the command table and the help included, is in `cli.ts`, which can be imported without running anything.
import { cliFailure, runCli } from './cli.js';

// Files and directories this process creates are its user's alone, whatever the shell's umask (the systemd units
// already set UMask=0077; installer steps and commands run by hand do not). Modes the code names (0600, 0700) stay.
process.umask(0o077);
runCli(process.argv.slice(2)).catch(cliFailure);
