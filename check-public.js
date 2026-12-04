'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const allowed = new Set([
    '.env.example', '.gitignore', '.gitattributes', 'package.json',
    'qqfarm.js', 'ranch.js', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
    'SECURITY.md', 'LICENSES/GPL-3.0.txt', 'deploy/qqfarm@.service',
    'scripts/check-public.js', 'test/fixtures.js', 'test/privacy.test.js',
    'test/friends.test.js', 'test/seeds.test.js', 'test/sell.test.js',
    'test/ranch.test.js', 'test/recovery.test.js',
]);
const errors = [];
let count = 0;
function walk(dir, relative = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        // Generated dependency and Git internals are never part of a source archive.
        if (!relative && ['.git', 'node_modules'].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { errors.push(`${name}: symbolic link`); continue; }
        if (entry.isDirectory()) { walk(full, name); continue; }
        if (!allowed.has(name)) { errors.push(`${name}: outside reviewed source manifest`); continue; }
        count++;
        const bytes = fs.readFileSync(full);
        if (bytes.includes(0)) errors.push(`${name}: binary content`);
        const text = bytes.toString('utf8');
        const rules = [
            ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
            ['credential-bearing login URL', /wss:\/\/[^\s'"`<>]+[?&](?:code|openid|token)=[a-f0-9]{24,}/i],
            ['GitHub token', /\b(?:ghp_|github_pat_)[a-zA-Z0-9_]{20,}/],
            ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
            ['embedded WASM payload', /const WASM_GZ_B64\s*=/],
        ];
        for (const [label, pattern] of rules) if (pattern.test(text)) errors.push(`${name}: ${label}`);
    }
}
walk(root);
for (const name of allowed) if (!fs.existsSync(path.join(root, name))) errors.push(`${name}: missing reviewed file`);
if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
} else {
    console.log(`PASS: ${count} reviewed source files; no runtime data or recognized credentials found.`);
    console.log('This scan does not establish licensing or detect every possible secret. Review new files before publication.');
}
