// Stands in for the terraform binary in server tests.
//   FAKE_TF_FAIL=<subcommand>  exit 1 on that subcommand
//   FAKE_TF_HANG=<subcommand>  never exit on that subcommand (until killed)
import { writeFileSync } from 'node:fs';

const [cmd] = process.argv.slice(2);
const { FAKE_TF_FAIL, FAKE_TF_HANG } = process.env;
process.stdout.write(`fake ${cmd} owner=${process.env.GITHUB_OWNER} token=${process.env.GITHUB_TOKEN ? 'set' : 'unset'}\n`);
if (cmd === FAKE_TF_HANG) setInterval(() => {}, 1000);
else if (cmd === FAKE_TF_FAIL) {
  process.stderr.write(`Error: ${cmd} failed\n`);
  process.exit(1);
} else {
  if (cmd === 'plan') {
    writeFileSync('tfplan', 'plan');
    process.stdout.write('Plan: 1 to import, 2 to add, 0 to change, 0 to destroy.\n');
  }
  if (cmd === 'apply') process.stdout.write('Apply complete!\n');
}
