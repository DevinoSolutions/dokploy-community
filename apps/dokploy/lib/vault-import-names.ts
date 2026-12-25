const toVariableName = (name: string) => {
	const normalized = name
		.replace(/[^a-zA-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
	return /^[0-9]/.test(normalized) ? `_${normalized}` : normalized || "SECRET";
};

/**
 * The environment variable each secret gets by default in "Import from Vault",
 * in the order of the list.
 *
 * Resync lists a secret as `<env>/<entry>:KEY`, and KEY is already the name the
 * app reads. Two entries holding the same KEY keep their whole name, so one
 * never replaces the other. Every other provider uses the whole name.
 */
export const importedVariableNames = (
	secretNames: string[],
	providerType: string | undefined,
): string[] => {
	const whole = secretNames.map(toVariableName);
	if (providerType !== "resync") return whole;

	const keys = secretNames.map((name) =>
		toVariableName(name.slice(name.lastIndexOf(":") + 1)),
	);
	return keys.map((key, index) =>
		keys.indexOf(key) === keys.lastIndexOf(key) ? key : (whole[index] ?? key),
	);
};
