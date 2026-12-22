// Makes a new password for staging's built-in login (docs/staging.md) and saves it in a file outside the repository.
// Only its salt and hash are kept here, in staging-login.json. Commit that and update staging: the old password then
// stops working, and every device has to sign in again.
//
//   npm run staging:login -- /somewhere/private/staging-login.txt
import { pbkdf2Sync, randomBytes, randomInt } from 'node:crypto';
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function stop(message) { console.error(message + ' No password was made.'); process.exit(1); }

const [given, ...more] = process.argv.slice(2);
if (!given || given.startsWith('-') || more.length) stop('Give one path for the password: npm run staging:login -- /somewhere/private/staging-login.txt');

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
let folder;
try { folder = realpathSync(dirname(resolve(given))); } catch { stop('That folder doesn\'t exist.'); }
const inside = relative(root, folder);
// Nor in another copy of it: .git is a folder in a clone and a file in a second worktree.
const cloned = path => existsSync(join(path, '.git')) || (dirname(path) !== path && cloned(dirname(path)));
if ((inside !== '..' && !inside.startsWith('..' + sep)) || cloned(folder)) stop('Choose a folder outside the repository and any copy of it, so the password can\'t be committed.');

const letters = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i
const password = Array.from({ length: 3 }, () => Array.from({ length: 5 }, () => letters[randomInt(letters.length)]).join('')).join('-');
// As hashPassword in src/auth.ts does it (test/staging.test.mjs signs in with one made here).
const salt = randomBytes(16).toString('hex');
const hash = 'p10000:' + pbkdf2Sync(password, salt, 10000, 32, 'sha256').toString('hex');

const file = join(folder, basename(given));
try { writeFileSync(file, `Username: strangers\nPassword: ${password}\n`, { flag: 'wx', mode: 0o600 }); }
catch (error) { stop(error.code === 'EEXIST' ? 'There is already a file there.' : `The file couldn't be saved (${error.code}).`); }
try { writeFileSync(join(root, 'staging-login.json'), JSON.stringify({ salt, hash }, null, 2) + '\n'); }
catch (error) { rmSync(file); stop(`staging-login.json couldn't be saved (${error.code}).`); }
console.log(`The new password is in ${file}. Give it to the owner, then commit staging-login.json and update staging. The old password then stops working.`);
