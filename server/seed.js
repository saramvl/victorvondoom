import bcrypt from 'bcryptjs';
import {
  closeDatabase,
  createUser,
  db,
  findUserByUsername,
} from './db.js';

const demoMode = process.env.DEMO_MODE === 'true';
const username = process.argv[2] || process.env.SEED_USERNAME || (demoMode ? 'demo' : '');
const password = process.argv[3] || process.env.SEED_PASSWORD || (demoMode ? 'Doom123!' : '');

if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username) || password.length < 6 || password.length > 128) {
  console.error('Usage: npm run seed -- <username> <password>');
  console.error('Username: 3–32 letters, numbers, dots, dashes or underscores. Password: 6–128 characters.');
  process.exit(1);
}

try {
  const existing = findUserByUsername(username);
  if (existing) {
    const passwordHash = await bcrypt.hash(password, 12);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, existing.id);
    console.log(`Updated account: ${existing.username}`);
  } else {
    const user = await createUser(username, password);
    console.log(`Created account: ${user.username}`);
  }
} finally {
  closeDatabase();
}
