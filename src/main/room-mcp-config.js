'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createMcpConfig(directory, port, searchPath) {
  const scriptPath = path.join(directory, 'room-mcp.js');
  return {
    provision() {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const source = fs.readFileSync(path.join(__dirname, 'room-mcp.js'));
      const temp = path.join(directory, '.room-mcp-' + randomUUID());
      try {
        fs.writeFileSync(temp, source, { flag: 'wx', mode: 0o700 });
        fs.chmodSync(temp, 0o700);
        fs.renameSync(temp, scriptPath);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    },
    snippet() {
      const command = searchPath().split(path.delimiter).filter(path.isAbsolute)
        .map((dir) => path.join(dir, 'node')).find((candidate) => {
          try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return fs.statSync(candidate).isFile();
          } catch { return false; }
        }) || 'node';
      const args = [scriptPath];
      const jsonExample = JSON.stringify({ mcpServers: { 'hangar-room-mcp': { command, args } } }, null, 2);
      return { scriptPath, port, command, args, jsonExample };
    },
  };
}

module.exports = { createMcpConfig };
