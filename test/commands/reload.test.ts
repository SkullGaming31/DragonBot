import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Collection, MessageFlags } from 'discord.js';
import ReloadCommand, { resolveCommandFilePath } from '../../src/Commands/Utilities/Reload';

vi.mock('../../src/Utilities/logger', () => ({
	info: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	debug: vi.fn(),
}));

const tempDirs: string[] = [];

function createTempCommand(fileName: string, body: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dragonbot-reload-'));
	tempDirs.push(dir);
	const filePath = path.join(dir, fileName);
	fs.writeFileSync(filePath, body, 'utf8');
	return filePath;
}

function makeInteraction(commandName: string, client: any, dryRun = false, guildId: string | null = 'g1') {
	return {
		client,
		guildId,
		options: {
			getString: (name: string) => (name === 'command' ? commandName : null),
			getBoolean: (name: string) => (name === 'dry' ? dryRun : null),
		},
		reply: vi.fn().mockResolvedValue(undefined),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		try {
			for (const entry of fs.readdirSync(dir)) {
				const fp = path.join(dir, entry);
				try {
					delete require.cache[require.resolve(fp)];
				} catch { /* ignore */ }
			}
		} catch { /* ignore */ }
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('reload command', () => {
	it('reloads updated CommonJS module content instead of serving stale cached output', async () => {
		const filePath = createTempCommand(
			'DifferentFilename.js',
			'module.exports = { default: { name: "ping", description: "v1", Category: "Developer", run: () => "3!" } };\n',
		);
		const initial = require(filePath).default;

		const commands = new Collection<string, any>([['ping', initial]]);
		const commandFiles = new Collection<string, string>([['ping', filePath]]);
		const registerCommands = vi.fn().mockResolvedValue(undefined);
		const client = { commands, commandFiles, registerCommands };

		expect(client.commands.get('ping').run()).toBe('3!');

		fs.writeFileSync(
			filePath,
			'module.exports = { default: { name: "ping", description: "v2", Category: "Developer", run: () => "1!" } };\n',
			'utf8',
		);

		const interaction = makeInteraction('ping', client);
		await (ReloadCommand as any).run({ interaction });

		expect(client.commands.get('ping').run()).toBe('1!');
		expect(client.commands.get('ping').description).toBe('v2');
		expect(registerCommands).toHaveBeenCalledTimes(1);
		expect(registerCommands.mock.calls[0][0].guildId).toBe('g1');
		expect(interaction.reply).toHaveBeenCalledWith(
			expect.objectContaining({ flags: MessageFlags.Ephemeral }),
		);
	});

	it('supports dry run without calling registerCommands', async () => {
		const filePath = createTempCommand(
			'DryCmd.js',
			'module.exports = { default: { name: "drycmd", description: "old", Category: "Utilities", run: () => "old" } };\n',
		);
		const initial = require(filePath).default;
		const commands = new Collection<string, any>([['drycmd', initial]]);
		const commandFiles = new Collection<string, string>([['drycmd', filePath]]);
		const registerCommands = vi.fn().mockResolvedValue(undefined);
		const client = { commands, commandFiles, registerCommands };

		fs.writeFileSync(
			filePath,
			'module.exports = { default: { name: "drycmd", description: "new", Category: "Utilities", run: () => "new" } };\n',
			'utf8',
		);

		const interaction = makeInteraction('drycmd', client, true);
		await (ReloadCommand as any).run({ interaction });

		expect(registerCommands).not.toHaveBeenCalled();
		expect(client.commands.get('drycmd').run()).toBe('new');
		expect(interaction.reply.mock.calls[0][0].content).toContain('"description": "new"');
	});

	it('preserves existing command when reloaded file exports an invalid module', async () => {
		const filePath = createTempCommand(
			'InvalidCmd.js',
			'module.exports = { default: { name: "invalidcmd", description: "ok", Category: "Utilities", run: () => "ok" } };\n',
		);
		const initial = require(filePath).default;
		const commands = new Collection<string, any>([['invalidcmd', initial]]);
		const commandFiles = new Collection<string, string>([['invalidcmd', filePath]]);
		const registerCommands = vi.fn().mockResolvedValue(undefined);
		const client = { commands, commandFiles, registerCommands };

		fs.writeFileSync(filePath, 'module.exports = { default: { name: "invalidcmd" } };\n', 'utf8');

		const interaction = makeInteraction('invalidcmd', client);
		await (ReloadCommand as any).run({ interaction });

		expect(client.commands.get('invalidcmd')).toBe(initial);
		expect(registerCommands).not.toHaveBeenCalled();
		expect(interaction.reply.mock.calls[0][0].content).toContain('did not export a valid command');
	});

	it('restores cache and preserves existing command when reloaded file throws on load', async () => {
		const filePath = createTempCommand(
			'BrokenCmd.js',
			'module.exports = { default: { name: "brokencmd", description: "ok", Category: "Utilities", run: () => "ok" } };\n',
		);
		const resolved = require.resolve(filePath);
		const initial = require(resolved).default;
		const originalCacheEntry = require.cache[resolved];

		const commands = new Collection<string, any>([['brokencmd', initial]]);
		const commandFiles = new Collection<string, string>([['brokencmd', filePath]]);
		const registerCommands = vi.fn().mockResolvedValue(undefined);
		const client = { commands, commandFiles, registerCommands };

		fs.writeFileSync(filePath, 'module.exports = { syntax error !!!\n', 'utf8');

		const interaction = makeInteraction('brokencmd', client);
		await (ReloadCommand as any).run({ interaction });

		expect(client.commands.get('brokencmd')).toBe(initial);
		expect(require.cache[resolved]).toBe(originalCacheEntry);
		expect(registerCommands).not.toHaveBeenCalled();
		expect(interaction.reply.mock.calls[0][0].content).toContain('error while reloading');
	});

	it('removes old key if reloaded command changes name', async () => {
		const filePath = createTempCommand(
			'RenamedCmd.js',
			'module.exports = { default: { name: "oldname", description: "v1", Category: "Utilities", run: () => "v1" } };\n',
		);
		const initial = require(filePath).default;
		const commands = new Collection<string, any>([['oldname', initial]]);
		const commandFiles = new Collection<string, string>([['oldname', filePath]]);
		const registerCommands = vi.fn().mockResolvedValue(undefined);
		const client = { commands, commandFiles, registerCommands };

		fs.writeFileSync(
			filePath,
			'module.exports = { default: { name: "newname", description: "v2", Category: "Utilities", run: () => "v2" } };\n',
			'utf8',
		);

		const interaction = makeInteraction('oldname', client);
		await (ReloadCommand as any).run({ interaction });

		expect(client.commands.has('oldname')).toBe(false);
		expect(client.commands.get('newname').run()).toBe('v2');
		expect(client.commandFiles.get('newname')).toBe(path.resolve(filePath));
	});

	it('falls back to case-insensitive category lookup and blocks category traversal', () => {
		const pingClient = {
			commands: new Collection<string, any>(),
		} as any;
		const resolved = resolveCommandFilePath(pingClient, 'ping', { name: 'ping', Category: 'Developer', run: () => 'stale' } as any);
		expect(resolved).not.toBeNull();
		expect(path.basename(resolved!).toLowerCase()).toBe('ping.ts');

		const traversal = resolveCommandFilePath(pingClient, 'interactionCreate', { name: 'interactionCreate', Category: '../Events/Interaction', run: () => null } as any);
		expect(traversal).toBeNull();
	});

	it('replies ephemerally when command does not exist or file cannot be found', async () => {
		const client = {
			commands: new Collection<string, any>([
				['ghost', { name: 'ghost', Category: 'DoesNotExist', run: () => null }],
			]),
			commandFiles: new Collection<string, string>(),
			registerCommands: vi.fn(),
		};

		const missing = makeInteraction('nope', client);
		await (ReloadCommand as any).run({ interaction: missing });
		expect(missing.reply.mock.calls[0][0].content).toContain('no command with name');

		const noFile = makeInteraction('ghost', client);
		await (ReloadCommand as any).run({ interaction: noFile });
		expect(noFile.reply.mock.calls[0][0].content).toContain('Command file not found');
	});
});
