/**
 * ZTTeam: Ghi cài đặt chặn lộ IP thật qua WebRTC vào profile Chrome (chạy TRƯỚC khi mở Chrome).
 * Cách dùng: node scripts/ztteam_chrome_prefs.js "<user-data-dir>"
 */
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir) { console.error('Thiếu đường dẫn profile'); process.exit(1); }
const defDir = path.join(dir, 'Default');
fs.mkdirSync(defDir, { recursive: true });
const file = path.join(defDir, 'Preferences');

let prefs = {};
try { prefs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { prefs = {}; }
prefs.webrtc = Object.assign({}, prefs.webrtc, {
  ip_handling_policy: 'disable_non_proxied_udp',
  multiple_routes_enabled: false,
  nonproxied_udp_enabled: false,
});
prefs.intl = Object.assign({}, prefs.intl, { accept_languages: 'en-US,en' });
fs.writeFileSync(file, JSON.stringify(prefs));
console.log(`[Chrome Prefs] Đã chặn WebRTC lộ IP cho profile: ${dir}`);
