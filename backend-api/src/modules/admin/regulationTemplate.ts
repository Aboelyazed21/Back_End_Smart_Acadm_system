import { z } from 'zod';

/**
 * The one strict JSON template a faculty's regulation is uploaded in.
 *
 * Everything in here is per faculty: its departments, its programs, its
 * courses and prerequisites, its grading scale and its policy text. A file is
 * accepted all at once or rejected with row-level errors; nothing is half
 * applied. Validation lives in validateRegulation below.
 */
const facultyCode = z.string().regex(/^[A-Z]{2,8}$/, 'must be 2 to 8 capital letters');
const courseCode = z.string().regex(/^[A-Z]{2,6}\d{3,5}$/, 'must be 2 to 6 capital letters followed by 3 to 5 digits');
const categoryCode = z.string().regex(/^[a-z][a-z0-9_]{2,49}$/, 'must be a lowercase code such as faculty_compulsory');

const departmentSchema = z
  .object({
    code: facultyCode,
    nameAr: z.string().min(2).max(200),
    nameEn: z.string().min(2).max(200),
  })
  .strict();

const programSchema = z
  .object({
    code: facultyCode,
    nameAr: z.string().min(2).max(200),
    nameEn: z.string().min(2).max(200),
    levels: z.number().int().min(1).max(7).default(4),
    compulsory: z.array(courseCode).default([]),
    labs: z.array(courseCode).default([]),
    project: z.array(courseCode).default([]),
    fieldTraining: courseCode.nullish(),
    selectedTopic: courseCode.nullish(),
    electivePool: z.string().max(40).nullish(),
  })
  .strict();

const gradeSchema = z
  .object({
    letter: z.string().min(1).max(4),
    minPct: z.number().min(0).max(100),
    maxPctExclusive: z.number().min(0).max(100).nullish(),
    points: z.number().min(0).max(4),
    passed: z.boolean().default(true),
    countsInGpa: z.boolean().default(true),
  })
  .strict();

const courseSchema = z
  .object({
    code: courseCode,
    nameAr: z.string().min(1).max(200),
    nameEn: z.string().min(1).max(200),
    credits: z.number().int().min(1).max(12),
    category: categoryCode,
    countsInGpa: z.boolean().default(true),
    levelHint: z.number().int().min(1).max(7),
    termHint: z.number().int().min(1).max(2),
    prerequisites: z
      .object({
        allOf: z.array(courseCode).default([]),
        minPassedCreditHours: z.number().int().min(0).max(400).nullish(),
      })
      .strict()
      .optional(),
    roles: z
      .record(
        facultyCode,
        z.enum(['compulsory', 'lab', 'project', 'field_training', 'selected_topic', 'elective']),
      )
      .optional(),
  })
  .strict();

export const regulationPayloadSchema = z
  .object({
    faculty: z
      .object({
        code: facultyCode,
        nameAr: z.string().min(2).max(200),
        nameEn: z.string().min(2).max(200),
      })
      .strict(),
    departments: z.array(departmentSchema).default([]),
    programs: z.array(programSchema).min(1),
    gradeScale: z.array(gradeSchema).min(1),
    courses: z.array(courseSchema).min(1),
    policyChunks: z
      .array(
        z
          .object({
            articleNo: z.string().max(20).optional(),
            title: z.string().max(200).optional(),
            text: z.string().min(1).max(20000),
          })
          .strict(),
      )
      .default([]),
    notes: z.string().max(2000).optional(),
  })
  .strict();

export type RegulationPayload = z.infer<typeof regulationPayloadSchema>;

export interface RegulationIssue {
  path: string;
  code: string;
  message: string;
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) dupes.add(value);
    seen.add(value);
  }
  return [...dupes];
}

/** Courses that take part in a prerequisite cycle, found with a depth-first walk. */
function prerequisiteCycles(courses: RegulationPayload['courses']): string[] {
  const prereqs = new Map<string, string[]>();
  for (const course of courses) prereqs.set(course.code, course.prerequisites?.allOf ?? []);
  const state = new Map<string, 0 | 1 | 2>();
  const inCycle = new Set<string>();
  const stack: string[] = [];

  const visit = (code: string): void => {
    const current = state.get(code) ?? 0;
    if (current === 2) return;
    if (current === 1) {
      const start = stack.indexOf(code);
      for (const node of stack.slice(start === -1 ? 0 : start)) inCycle.add(node);
      return;
    }
    state.set(code, 1);
    stack.push(code);
    for (const next of prereqs.get(code) ?? []) {
      if (prereqs.has(next)) visit(next);
    }
    stack.pop();
    state.set(code, 2);
  };

  for (const course of courses) visit(course.code);
  return [...inCycle];
}

export function validateRegulation(payload: unknown): {
  ok: boolean;
  issues: RegulationIssue[];
  data?: RegulationPayload;
} {
  const parsed = regulationPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.') || '(root)',
        code: 'SCHEMA',
        message: issue.message,
      })),
    };
  }
  const data = parsed.data;
  const issues: RegulationIssue[] = [];
  const add = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message });
  };

  for (const code of duplicates(data.courses.map((c) => c.code))) {
    add(`courses.${code}`, 'DUPLICATE_COURSE', `course ${code} appears more than once`);
  }
  for (const code of duplicates(data.programs.map((p) => p.code))) {
    add(`programs.${code}`, 'DUPLICATE_PROGRAM', `program ${code} appears more than once`);
  }
  for (const code of duplicates(data.departments.map((d) => d.code))) {
    add(`departments.${code}`, 'DUPLICATE_DEPARTMENT', `department ${code} appears more than once`);
  }
  for (const letter of duplicates(data.gradeScale.map((g) => g.letter))) {
    add(`gradeScale.${letter}`, 'DUPLICATE_GRADE', `grade ${letter} appears more than once`);
  }

  const courseCodes = new Set(data.courses.map((c) => c.code));
  const programCodes = new Set(data.programs.map((p) => p.code));
  const levelsByProgram = new Map(data.programs.map((p) => [p.code, p.levels]));
  const maxLevels = Math.max(...data.programs.map((p) => p.levels));

  for (const course of data.courses) {
    for (const required of course.prerequisites?.allOf ?? []) {
      if (!courseCodes.has(required)) {
        add(
          `courses.${course.code}.prerequisites`,
          'UNKNOWN_PREREQUISITE',
          `${course.code} lists prerequisite ${required}, which is not in this regulation`,
        );
      }
      if (required === course.code) {
        add(`courses.${course.code}.prerequisites`, 'SELF_PREREQUISITE', `${course.code} requires itself`);
      }
    }
    for (const program of Object.keys(course.roles ?? {})) {
      if (program !== 'ALL' && !programCodes.has(program)) {
        add(
          `courses.${course.code}.roles`,
          'UNKNOWN_PROGRAM',
          `${course.code} is assigned to program ${program}, which is not in this regulation`,
        );
      }
    }
    const roleLevels = Object.keys(course.roles ?? {})
      .filter((program) => program !== 'ALL')
      .map((program) => levelsByProgram.get(program) ?? maxLevels);
    const levelLimit = roleLevels.length ? Math.max(...roleLevels) : maxLevels;
    if (course.levelHint > levelLimit) {
      add(
        `courses.${course.code}.levelHint`,
        'LEVEL_OUT_OF_RANGE',
        `${course.code} is at level ${course.levelHint} but the program has ${levelLimit} levels`,
      );
    }
  }

  for (const cycleCode of prerequisiteCycles(data.courses)) {
    add(`courses.${cycleCode}`, 'PREREQUISITE_CYCLE', `${cycleCode} is part of a prerequisite cycle`);
  }

  for (const program of data.programs) {
    const lists: Array<[string, string[]]> = [
      ['compulsory', program.compulsory],
      ['labs', program.labs],
      ['project', program.project],
      ['fieldTraining', program.fieldTraining ? [program.fieldTraining] : []],
      ['selectedTopic', program.selectedTopic ? [program.selectedTopic] : []],
    ];
    for (const [name, list] of lists) {
      for (const code of list) {
        if (!courseCodes.has(code)) {
          add(
            `programs.${program.code}.${name}`,
            'UNKNOWN_COURSE',
            `program ${program.code} lists ${code}, which is not in this regulation`,
          );
        }
      }
    }
  }

  const sortedGrades = [...data.gradeScale].sort((a, b) => b.minPct - a.minPct);
  const lowest = sortedGrades[sortedGrades.length - 1];
  if (lowest && lowest.minPct !== 0) {
    add('gradeScale', 'GRADE_GAP', `the lowest grade starts at ${lowest.minPct}%, so 0 to ${lowest.minPct}% has no grade`);
  }
  for (let i = 1; i < sortedGrades.length; i += 1) {
    const higher = sortedGrades[i - 1]!;
    const lower = sortedGrades[i]!;
    const boundary = lower.maxPctExclusive ?? null;
    if (boundary !== higher.minPct) {
      add(
        `gradeScale.${lower.letter}`,
        'GRADE_GAP',
        `${lower.letter} must end where ${higher.letter} starts (${higher.minPct}%), found ${boundary ?? 'an open top'}`,
      );
    }
  }
  const top = sortedGrades[0];
  if (top && top.maxPctExclusive != null && top.maxPctExclusive !== 100) {
    add('gradeScale', 'GRADE_GAP', `the highest grade ${top.letter} ends at ${top.maxPctExclusive}%, so the top of the scale is uncovered`);
  }

  return { ok: issues.length === 0, issues, data };
}

/** Credits per category, so the upload can be checked against the regulation totals. */
export function categoryTotals(data: RegulationPayload): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const course of data.courses) {
    totals[course.category] = (totals[course.category] ?? 0) + course.credits;
  }
  return totals;
}
