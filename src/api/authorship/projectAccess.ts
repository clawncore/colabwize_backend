import { prisma } from "../../lib/prisma";

export function findAccessibleAuthorshipProject(projectId: string, userId: string) {
  return prisma.project.findFirst({
    where: {
      id: projectId,
      OR: [
        { user_id: userId },
        { collaborators: { some: { user_id: userId } } },
        { workspace: { members: { some: { user_id: userId } } } },
      ],
    },
    select: { id: true, title: true, word_count: true },
  });
}
