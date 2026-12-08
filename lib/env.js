import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loads .env from the Retake folder. server.js imports this first, because
// other modules read their settings as soon as they load. Variables already
// set in the shell win over the file.
try {
    process.loadEnvFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env'));
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}
