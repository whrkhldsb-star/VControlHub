/** Opt in from a unit test that uses real setting resolution with no persisted overrides. */
export const prisma = {
  setting: {
    findUnique: async () => null,
    findMany: async () => [],
  },
};
