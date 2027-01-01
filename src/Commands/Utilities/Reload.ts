import { ApplicationCommandOptionType, ApplicationCommandType, MessageFlags } from 'discord.js';
import type { ApplicationCommandDataResolvable } from 'discord.js';
import path from 'path';
import fs from 'fs';
import { Command } from '../../Structures/Command';
import { ExtendedClient } from '../../Structures/Client';
import type { CommandType } from '../../Typings/Command';
import { info as logInfo, error as logError } from '../../Utilities/logger';

type CommandLike = {
	name?: string;
	description?: string;
	type?: number;
	options?: unknown[];
	defaultMemberPermissions?: unknown;
	nameLocalizations?: unknown;
	descriptionLocalizations?: unknown;
	Category?: string;
	run?: unknown;
};

export function resolveCommandFilePath(client: ExtendedClient, commandName: string, command: CommandType): string | null {
	const trackedPath = client.commandFiles?.get(command.name) ?? client.commandFiles?.get(commandName);
	if (trackedPath && fs.existsSync(trackedPath)) {
		return path.resolve(trackedPath);
	}

	if (!command.Category) {
		return null;
	}

	const commandsRoot = path.resolve(__dirname, '../../Commands');
	const categoryDir = path.resolve(commandsRoot, command.Category);
	if (!categoryDir.startsWith(commandsRoot + path.sep) || !fs.existsSync(categoryDir)) {
		return null;
	}

	const preferredExt = path.extname(__filename).toLowerCase() === '.js' ? '.js' : '.ts';
	const fallbackExt = preferredExt === '.js' ? '.ts' : '.js';
	const extensions = [preferredExt, fallbackExt];

	for (const ext of extensions) {
		const exactPath = path.join(categoryDir, `${command.name}${ext}`);
		if (fs.existsSync(exactPath)) {
			return exactPath;
		}
	}

	const entries = fs.readdirSync(categoryDir);
	for (const ext of extensions) {
		const target = `${command.name.toLowerCase()}${ext}`;
		const match = entries.find((entry) => entry.toLowerCase() === target);
		if (match) {
			return path.join(categoryDir, match);
		}
	}

	return null;
}

function clearRequireCache(resolvedPath: string): NodeModule | undefined {
	let previous = require.cache[resolvedPath];
	if (process.platform === 'win32') {
		const normalized = resolvedPath.toLowerCase();
		for (const key of Object.keys(require.cache)) {
			if (path.resolve(key).toLowerCase() === normalized) {
				if (!previous) previous = require.cache[key];
				delete require.cache[key];
			}
		}
	} else {
		delete require.cache[resolvedPath];
	}
	return previous;
}

export default new Command({
	// ISSUE: Command is not outputting new command data ex. first ping outputs 3! alter the command in the code and change it to output 1! but still outputs 3!
	name: 'reload',
	description: 'Reloads command',
	UserPerms: ['ManageGuild'],
	BotPerms: ['ManageGuild'],
	defaultMemberPermissions: ['ManageGuild'],
	Category: 'Utilities',
	type: ApplicationCommandType.ChatInput,
	options: [
		{
			name: 'command',
			description: 'the command to reload',
			type: ApplicationCommandOptionType.String,
			required: true
		}
		,
		{
			name: 'dry',
			description: 'show the command JSON that would be registered',
			type: ApplicationCommandOptionType.Boolean,
			required: false
		}
	],
	run: async ({ interaction }) => {
		const commandName = interaction.options.getString('command', true).toLowerCase();
		const dryRun = interaction.options.getBoolean('dry') ?? false;
		const client = interaction.client as ExtendedClient;
		const command = client.commands.get(commandName);

		if (!command) {
			await interaction.reply({ content: `There is no command with name \`${commandName}\`!`, flags: MessageFlags.Ephemeral });
			return;
		}

		try {
			const commandFilePath = resolveCommandFilePath(client, commandName, command);
			if (!commandFilePath) {
				await interaction.reply({ content: `Command file not found for \`${command.name}\`.`, flags: MessageFlags.Ephemeral });
				return;
			}

			const resolvedPath = require.resolve(commandFilePath);
			logInfo('reload: resolved commandFilePath', { commandFilePath: resolvedPath });

			const previousCacheEntry = clearRequireCache(resolvedPath);
			let newCommandModule: unknown;
			try {
				newCommandModule = require(resolvedPath);
			} catch (loadError) {
				if (previousCacheEntry) {
					require.cache[resolvedPath] = previousCacheEntry;
				}
				throw loadError;
			}

			const candidate = ((newCommandModule as { default?: unknown })?.default ?? newCommandModule) as CommandLike;
			if (!candidate || typeof candidate.name !== 'string' || !candidate.name || typeof candidate.run !== 'function') {
				if (previousCacheEntry) {
					require.cache[resolvedPath] = previousCacheEntry;
				}
				await interaction.reply({ content: 'Reloaded module did not export a valid command.', flags: MessageFlags.Ephemeral });
				return;
			}

			// Update in-memory command collection (and clean up stale key if renamed)
			if (candidate.name !== command.name) {
				client.commands.delete(command.name);
				client.commandFiles?.delete(command.name);
			}
			client.commands.set(candidate.name, candidate as unknown as CommandType);
			client.commandFiles?.set(candidate.name, resolvedPath);

			// If dry-run, show the JSON that would be registered and skip REST calls
			if (dryRun) {
				const json = {
					name: candidate.name,
					description: candidate.description ?? 'No description',
					type: candidate.type ?? 1,
					options: candidate.options ?? []
				};
				await interaction.reply({ content: `Dry run - command JSON:\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\``, flags: MessageFlags.Ephemeral });
				return;
			}

			// Re-register the full command set with Discord so the updated command is applied
			// Build the ApplicationCommandData array from the in-memory commands collection
			const allCommands = Array.from(client.commands.values()).map((cmd) => ({
				name: (cmd as CommandLike).name,
				description: (cmd as CommandLike).description ?? 'No description',
				type: (cmd as CommandLike).type ?? 1,
				options: (cmd as CommandLike).options ?? [],
				defaultMemberPermissions: (cmd as CommandLike).defaultMemberPermissions ?? undefined,
				nameLocalizations: (cmd as CommandLike).nameLocalizations ?? undefined,
				descriptionLocalizations: (cmd as CommandLike).descriptionLocalizations ?? undefined
			})) as unknown as ApplicationCommandDataResolvable[];

			// Use the guild where the reload was invoked for fastest propagation. Fall back to env-configured dev guild if available.
			const targetGuildId = interaction.guildId ?? (process.env.ENVIRONMENT === 'dev' ? process.env.DEV_DISCORD_GUILD_ID : undefined);
			await client.registerCommands({
				commands: allCommands,
				guildId: targetGuildId
			});

			await interaction.reply({ content: `Command \`${candidate.name}\` was reloaded and the command set was re-registered.`, flags: MessageFlags.Ephemeral });
		} catch (error) {
			logError('reload: error reloading command', { error: (error as Error)?.message ?? String(error) });
			if (error instanceof Error) {
				await interaction.reply({ content: `There was an error while reloading a command \`${command.name}\`. See logs.`, flags: MessageFlags.Ephemeral });
			}
		}
		// await interaction.reply({ content: `Command is currently under development`, flags: MessageFlags.Ephemeral });
	}
});