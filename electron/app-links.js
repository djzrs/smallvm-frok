// Make the shared top-level folders (Libraries, Examples, esp32, precompiled,
// translations) reachable from app/ when running the IDE from a source checkout.
//
// The repository stores app/Libraries etc. as symlinks. On systems where Git did
// not create symlinks (for example, Windows without Developer Mode), those
// entries are plain files containing "../Libraries". Electron loads
// app/microblocks.html via file://, so relative fetch() calls need real folders.
// Replace such placeholder files with directory links/junctions.

const fs = require('node:fs');
const path = require('node:path');

const APP_LINKS = ['Libraries', 'Examples', 'esp32', 'precompiled', 'translations'];

function ensureAppLinks() {
	const appDir = path.resolve(__dirname, '../app');
	for (const name of APP_LINKS) {
		const dest = path.join(appDir, name);
		const target = path.join(appDir, '..', name);
		try {
			let stat = null;
			try {
				stat = fs.lstatSync(dest);
			} catch (error) {
				if (error.code !== 'ENOENT') throw error;
			}
			if (stat && stat.isDirectory()) continue;
			if (stat && stat.isFile()) {
				const text = fs.readFileSync(dest, 'utf8').trim();
				if (text !== '../' + name && text !== '../' + name + '/') continue;
				fs.unlinkSync(dest);
			} else if (stat) {
				continue;
			}
			if (process.platform === 'win32') {
				fs.symlinkSync(path.resolve(target), dest, 'junction');
			} else {
				fs.symlinkSync('../' + name, dest, 'dir');
			}
		} catch (error) {
			console.warn('Could not link app/' + name + ':', error.message);
		}
	}
}

module.exports = { ensureAppLinks };