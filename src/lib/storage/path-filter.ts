import { escapeLikeLiteral } from "@/lib/db/like-pattern";

// Prisma's insensitive `equals` uses ILIKE; singleton IN compares literal values.
export function pathEquals(path: string, insensitive = false) {
  return insensitive ? { in: [path], mode: "insensitive" as const } : path;
}

export function pathStartsWith(prefix: string, insensitive = false) {
  return { startsWith: escapeLikeLiteral(prefix), ...(insensitive && { mode: "insensitive" as const }) };
}
