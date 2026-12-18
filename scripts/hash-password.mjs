#!/usr/bin/env node
// Generates the password_hash / password_salt pair for a teacher row.
//
//   node scripts/hash-password.mjs "my password"
//
// Then insert the teacher:
//
//   npx wrangler d1 execute screencast --remote --command \
//     "INSERT INTO teachers (email, password_hash, password_salt) VALUES ('you@school.edu', '<hash>', '<salt>')"

import { pbkdf2Sync, randomBytes } from "node:crypto";

const ITERATIONS = 100_000;
const KEYLEN = 32;
const DIGEST = "sha256";

const password = process.argv[2];
if (!password) {
  console.error('Usage: node scripts/hash-password.mjs "your password"');
  process.exit(1);
}

const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, ITERATIONS, KEYLEN, DIGEST);

console.log("");
console.log("  password_hash:", hash.toString("hex"));
console.log("  password_salt:", salt.toString("hex"));
console.log("");
console.log("  INSERT INTO teachers (email, password_hash, password_salt)");
console.log(`  VALUES ('you@school.edu', '${hash.toString("hex")}', '${salt.toString("hex")}');`);
console.log("");
