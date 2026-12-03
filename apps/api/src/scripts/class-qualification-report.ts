import { createPrismaClient } from '@gym/database';
import { UserRole } from '@gym/contracts';

/** Read-only mapping aid. Suggestions are never written as qualifications. */
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  // Avoid AppModule: a read-only report must never start scheduled business jobs.
  const db = createPrismaClient(url);
  try {
    const [subjects, trainers] = await Promise.all([
      db.gymClass.findMany({
        select: { id: true, name: true, isActive: true },
      }),
      db.employeeProfile.findMany({
        where: {
          user: { roles: { some: { role: { code: UserRole.TRAINER } } } },
        },
        select: {
          id: true,
          fullName: true,
          specialties: true,
          specialization: true,
          classQualifications: { select: { classId: true } },
          classSchedules: {
            where: { status: 'SCHEDULED', endsAt: { gt: new Date() } },
            select: { classId: true },
          },
        },
        orderBy: { fullName: 'asc' },
      }),
    ]);
    const normalize = (value: string) =>
      value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('vi-VN');
    console.log(
      JSON.stringify(
        {
          readOnly: true,
          requiresAdminReview: true,
          subjects,
          trainers: trainers.map((trainer) => ({
            employeeId: trainer.id,
            fullName: trainer.fullName,
            legacySpecialties: trainer.specialties,
            legacySpecialization: trainer.specialization,
            assignedClassIds: trainer.classQualifications.map(
              (row) => row.classId,
            ),
            futureScheduleClassIds: [
              ...new Set(trainer.classSchedules.map((row) => row.classId)),
            ],
            exactNameCandidates: subjects
              .filter(
                (subject) =>
                  subject.isActive &&
                  [...trainer.specialties, trainer.specialization ?? ''].some(
                    (text) => normalize(text) === normalize(subject.name),
                  ),
              )
              .map((subject) => subject.id),
          })),
        },
        null,
        2,
      ),
    );
  } finally {
    await db.$disconnect();
  }
}
void main().catch(() => {
  console.error('Không thể lập báo cáo bộ môn. Kiểm tra kết nối và migration.');
  process.exitCode = 1;
});
