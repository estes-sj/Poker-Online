/** Error text that is safe to show a player: database errors carry queries and file paths. */
export function getPublicErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && !error.name.startsWith("PrismaClient")) {
    return error.message;
  }

  return fallback;
}
