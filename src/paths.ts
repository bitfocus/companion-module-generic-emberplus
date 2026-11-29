/**
 * A path as given to an action, feedback or the config, as the module reads it: `/` taken as `.`, trimmed, and where
 * its last `[…]` holds a numeric path, that numeric path alone (`Input gain[1.2.3]` is `1.2.3`). Brackets holding
 * anything else are part of the path. Its own file, so that discovery can check a path against it without importing
 * util, which imports the actions
 */
export function resolvePath(path: string): string {
	const pathString: string = path.replaceAll('/', '.').trim()
	const lastOpenBracket = pathString.lastIndexOf('[')
	const lastCloseBracket = pathString.lastIndexOf(']')

	// Check if both brackets exist and close bracket comes after open bracket
	if (lastOpenBracket !== -1 && lastCloseBracket !== -1 && lastCloseBracket > lastOpenBracket) {
		const candidate = pathString.substring(lastOpenBracket + 1, lastCloseBracket)
		if (/^\d+(\.\d+)*$/.test(candidate)) {
			return candidate
		}
	}

	return pathString
}
