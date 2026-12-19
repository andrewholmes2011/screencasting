// Usage: npm run hash-password -- "your-long-password"
// Prints a value to paste into: INSERT INTO teachers (username, password_hash) VALUES (...);
// Format must match src/auth.ts verifyPassword().
import { pbkdf2Sync, randomBytes } from "node:crypto";

const password = process.argv[2];
if (!password || password.length < 12) {
  console.error('Usage: npm run hash-password -- "<password of at least 12 characters>"');
  process.exit(1);
}

const iterations = 100000; // Workers' PBKDF2 maximum
const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, iterations, 32, "sha256");
console.log(`pbkdf2$${iterations}$${salt.toString("base64")}$${hash.toString("base64")}`);
