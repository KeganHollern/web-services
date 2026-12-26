import axios, { AxiosError } from 'axios';

/** There is no such secret, usually because it was already opened. */
export class SecretGone extends Error {}

/**
 * Fetches the encrypted secret from the API.
 * @param id The secret ID.
 * @returns The encrypted data as a string.
 * @throws SecretGone when it no longer exists, and Error on any other failure.
 */
export async function fetchSecret(id: string): Promise<string> {
    try {
        const response = await axios.get<string>(`/api/secret/${encodeURIComponent(id)}`);
        return response.data;
    } catch (error: unknown) {
        if (error instanceof AxiosError && error.response?.status === 404) throw new SecretGone();
        if (error instanceof AxiosError) {
            throw new Error(`API fetch failed: ${error.response?.data?.error || error.message || "unknown"}`);
        } else if (error instanceof Error) {
            throw new Error(`API fetch failed: ${error.message}`);
        } else {
            throw new Error("API fetch failed: unknown error");
        }
    }
}

/**
 * Pushes the encrypted secret to the API.
 * @param content The encrypted content
 * @returns The unique ID of the secret.
 * @throws Error on fetch failure
 */
export async function pushSecret(content: string): Promise<string> {
    try {
        const response = await axios.post<string>("/api/secret/create", { content });
        return response.data;
    } catch (error: unknown) {
        if (error instanceof AxiosError) {
            throw new Error(`API fetch failed: ${error.response?.data?.error || error.message || "unknown"}`);
        } else if (error instanceof Error) {
            throw new Error(`API fetch failed: ${error.message}`);
        } else {
            throw new Error("API fetch failed: unknown error");
        }
    }
}