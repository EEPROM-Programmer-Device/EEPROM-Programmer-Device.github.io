# EEPROM Programmer Device — web

Web side of the AHTH portable EEPROM programmer (ESP32-S3).
Firmware lives in a separate repo (`VSCode_Graph_EEROM_Reader_Program`).

- Site: https://eeprom-programmer-device.github.io/ (GitHub Pages, branch `main`, root)
  - `index.html` + `assets/` — sign in / register, Devices (pair with 6-digit code), Files (upload, send to device, download), Admin (approve users)
  - `config.js` — address of the Worker (`API_URL`)
- Server: its own Cloudflare Worker + D1 (not shared with AHTH Graph Generator), in `server/worker/`, deployed by hand.
  Setup steps: `server/worker/SETUP.md`. No secrets in this repo (they are Worker secrets).
