import { expect } from '@open-wc/testing';
import { allSnippets, claudeCodeSnippet, codexSnippet, mcpUrl } from '../mcp-snippets.ts';

describe('MCP client setup', () => {
  const token = 'client"\\token';
  for (const port of [3001, 4100]) {
    it(`generates all eight configurations on port ${port}`, () => {
      const snippets = allSnippets(port, token);
      expect(snippets.map(s => s.kind)).to.deep.equal(['claude-code', 'codex', 'cursor', 'vscode', 'zcode', 'windsurf', 'opencode', 'http']);
      for (const { kind, where, text } of snippets) {
        expect(where).to.not.equal('');
        if (kind === 'http') {
          expect(JSON.parse(text)).to.deep.equal({ url: mcpUrl(port), headers: { Authorization: 'Bearer ' + token } });
          continue;
        }
        expect(text).to.include('@gitduda/mcp-server');
        expect(text.includes('GITDUDA_MCP_URL')).to.equal(port !== 3001);
        if (port !== 3001) expect(text).to.contain(mcpUrl(port));
        if (kind === 'claude-code' || kind === 'codex') continue;
        const config = JSON.parse(text);
        const server = (config.servers ?? config.mcpServers ?? config.mcp).gitduda;
        expect((server.env ?? server.environment).GITDUDA_MCP_TOKEN).to.equal(token);
        const command = kind === 'opencode' ? server.command : [server.command, ...server.args];
        expect(command).to.deep.equal(['npx', '-y', '@gitduda/mcp-server']);
      }
    });
  }

  it('escapes shell and TOML values', () => {
    expect(claudeCodeSnippet(3001, "it's")).to.include("'GITDUDA_MCP_TOKEN=it'\\''s'");
    expect(codexSnippet(3001, token + '\n')).to.include(JSON.stringify(token + '\n'));
  });
});
