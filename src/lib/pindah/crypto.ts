// AES-GCM for Pindah app passwords. The key is the MIGRATION_KEY Worker secret (base64, 32 bytes); the row id is
// bound as additional data so a ciphertext copied onto another row will not decrypt.
const VERSION = "v1";

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function importKey(keyBase64: string | undefined): Promise<CryptoKey> {
	if (!keyBase64) throw new Error("MIGRATION_KEY is not set");
	let raw: Uint8Array<ArrayBuffer>;
	try {
		raw = fromBase64(keyBase64.trim());
	} catch {
		throw new Error("MIGRATION_KEY is not valid base64");
	}
	if (raw.byteLength !== 32) throw new Error("MIGRATION_KEY must be 32 bytes (base64)");
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(keyBase64: string | undefined, plaintext: string, aad: string): Promise<string> {
	const key = await importKey(keyBase64);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) }, key, new TextEncoder().encode(plaintext));
	return `${VERSION}.${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

export async function decryptSecret(keyBase64: string | undefined, sealed: string, aad: string): Promise<string> {
	const [version, iv, data] = sealed.split(".");
	if (version !== VERSION || !iv || !data) throw new Error("Stored credential is unreadable");
	const key = await importKey(keyBase64);
	try {
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv), additionalData: new TextEncoder().encode(aad) }, key, fromBase64(data));
		return new TextDecoder().decode(plain);
	} catch {
		throw new Error("Stored credential could not be decrypted");
	}
}
