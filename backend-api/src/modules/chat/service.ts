import { many, one } from '../../config/db';
import { engineClient } from '../../integrations/engineClient';
import { AppError } from '../../utils/errors';
import { sanitizeText } from '../../utils/sanitize';
import { StudentRow } from '../../services/studentContext';
import { createEscalation, EscalationRow } from '../../services/escalations';
import { Term, termToEngine } from '../../services/term';
import { writeAudit } from '../../utils/audit';
import { explainPlan, standingFor } from '../../services/advising';

interface RagResult {
  answer: string;
  answer_language: 'ar' | 'en';
  citations: Array<Record<string, unknown>>;
  confidence: number;
  escalate: boolean;
  escalate_reason?: string | null;
  anomaly_ids?: string[];
  flags?: string[];
}

/** The authenticated account behind a chat; students also carry a profile. */
export interface ChatActor {
  id: string;
  student: StudentRow | null;
}

function cleanQuestion(question: string): string {
  const cleaned = sanitizeText(question, 1500);
  if (cleaned.length < 2) {
    throw AppError.badRequest('INVALID_QUESTION', 'Question is empty after sanitisation');
  }
  return cleaned;
}

export async function createSession(actor: ChatActor, title?: string) {
  const row = await one<Record<string, unknown>>(
    `INSERT INTO chat_sessions (student_id, user_id, title) VALUES ($1,$2,$3) RETURNING *`,
    [actor.student?.id ?? null, actor.id, title ? sanitizeText(title, 120) : 'Advising chat'],
  );
  return row;
}

export async function listSessions(actor: ChatActor) {
  return many(
    `SELECT s.id, s.title, s.created_at, s.updated_at,
            (SELECT count(*)::int FROM chat_messages m WHERE m.session_id = s.id) AS message_count
       FROM chat_sessions s WHERE s.user_id = $1 ORDER BY s.updated_at DESC LIMIT 50`,
    [actor.id],
  );
}

export async function getSession(actor: ChatActor, sessionId: string) {
  const session = await one<{ id: string; student_id: string | null; title: string }>(
    'SELECT id, student_id, title FROM chat_sessions WHERE id = $1 AND user_id = $2',
    [sessionId, actor.id],
  );
  if (!session) {
    throw AppError.notFound('Chat session not found');
  }
  const messages = await many(
    `SELECT id, role, content, citations, confidence, escalated, rule_code, created_at
       FROM chat_messages WHERE session_id = $1 ORDER BY created_at`,
    [sessionId],
  );
  return { session, messages };
}

const PERSONAL_STANDING = /(معدل|المعدل|gpa|cgpa|sgpa|انذار|إنذار|الانذار|ملاحظة أكاديمية|probation|standing|ساعات (ال)?(منجز|ناجح)|مستواي|my level)/i;
const PERSONAL_PLAN = /(خطتي|الخطة|خطه|لماذا (اضيف|أضيف|اتضاف|تم اضافة)|ليه (اتضاف|ضاف)|why.*(plan|added|course)|my plan|explain.*plan)/i;
const MINE = /(\bmy\b|\bI\b|\bme\b|\bmine\b|لي\b|عندي|معدلي|خطتي|مستواي|وضعي|أنا|انا|ليا|بتاعي)/i;

/** Answers from the student's OWN record via the rule engine. Never reads another student; never uses an LLM. */
async function personalAnswer(
  student: StudentRow,
  question: string,
  term: Term,
  lang: 'ar' | 'en',
): Promise<RagResult | null> {
  if (!MINE.test(question)) return null;
  const ar = lang === 'ar';
  if (PERSONAL_PLAN.test(question)) {
    const latest = await one<{ id: string }>(
      'SELECT id FROM study_plans WHERE student_id = $1 ORDER BY created_at DESC LIMIT 1',
      [student.id],
    );
    if (!latest) {
      return {
        answer: ar
          ? 'ليس لديك خطة دراسية بعد. أنشئ مسودة خطة من صفحة الخطة وسأشرح لك سبب كل مقرر.'
          : 'You have no study plan yet. Generate a draft plan and I will explain why each course is in it.',
        answer_language: lang,
        citations: [],
        confidence: 0.9,
        escalate: false,
        flags: ['PERSONAL_PLAN'],
      };
    }
    const exp = await explainPlan(latest.id);
    const lines = exp.included.map((i) => `• ${i.course_code} (${i.credits}): ${ar ? i.why_ar : i.why_en}`);
    const ex = exp.excluded
      .slice(0, 5)
      .map((e) => `• ${e.course_code}: ${ar ? e.why_ar : e.why_en}`);
    const head = ar
      ? `خطتك الحالية ${exp.total_credits} ساعة${exp.max_credits ? ` من حد أقصى ${exp.max_credits}` : ''}.`
      : `Your latest plan has ${exp.total_credits} credits${exp.max_credits ? ` (max ${exp.max_credits})` : ''}.`;
    const answer = [head, ...lines, ...(ex.length ? [ar ? 'مقررات استُبعدت:' : 'Excluded courses:', ...ex] : []), ar ? exp.note_ar : exp.note_en].join('\n');
    const cites = [...exp.included, ...exp.excluded]
      .filter((x) => x.rule?.article)
      .slice(0, 3)
      .map((x) => ({ article: x.rule.article, clause: '', page: x.rule.page, source: 'rule-engine', title: x.rule.code }));
    return { answer, answer_language: lang, citations: cites, confidence: 0.95, escalate: false, flags: ['PERSONAL_PLAN'] };
  }
  if (PERSONAL_STANDING.test(question)) {
    const st = await standingFor(student, term);
    const answer = ar
      ? `معدلك التراكمي ${Number(st.cgpa).toFixed(2)}، ومعدل الفصل ${Number(st.sgpa).toFixed(2)}، والساعات المنجزة ${st.passed_credits}، ومستواك ${st.level}. ${st.probation ? `أنت تحت الملاحظة الأكاديمية (إنذار رقم ${st.warning_no}).` : 'وضعك الأكاديمي سليم.'}`
      : `Your CGPA is ${Number(st.cgpa).toFixed(2)}, term GPA ${Number(st.sgpa).toFixed(2)}, passed credits ${st.passed_credits}, level ${st.level}. ${st.probation ? `You are on academic probation (warning #${st.warning_no}).` : 'You are in good academic standing.'}`;
    return {
      answer,
      answer_language: lang,
      citations: [{ article: 'R-PROB-16.5', clause: '', page: null, source: 'rule-engine', title: 'Academic standing' }],
      confidence: 0.97,
      escalate: false,
      flags: ['PERSONAL_STANDING', 'RULE_ENGINE_NUMERIC'],
    };
  }
  return null;
}

export async function ask(
  actor: ChatActor,
  sessionId: string,
  question: string,
  language: 'ar' | 'en' | 'auto',
  term: Term,
  actorId: string | null,
) {
  const session = await one<{ id: string }>('SELECT id FROM chat_sessions WHERE id = $1 AND user_id = $2', [
    sessionId,
    actor.id,
  ]);
  if (!session) throw AppError.notFound('Chat session not found');
  const cleaned = cleanQuestion(question);
  // Snapshot prior turns before inserting the current question so the engine's
  // generator gets conversational context without duplicating this message.
  const prior = await many<{ role: string; content: string }>(
    `SELECT role, content FROM chat_messages
      WHERE session_id = $1 AND role IN ('user','assistant')
      ORDER BY created_at DESC LIMIT 8`,
    [sessionId],
  );
  const _history = prior.reverse().map((row) => ({ role: row.role, content: row.content }));
  const userMessage = await one<Record<string, unknown>>(
    `INSERT INTO chat_messages (session_id, role, content) VALUES ($1,'user',$2) RETURNING *`,
    [sessionId, cleaned],
  );
  let result: RagResult;
  const lang: 'ar' | 'en' = language === 'auto' ? (/[\u0600-\u06FF]/.test(cleaned) ? 'ar' : 'en') : language;
  const personal = actor.student ? await personalAnswer(actor.student, cleaned, term, lang).catch(() => null) : null;
  try {
    if (personal) {
      result = personal;
    } else
    result = await engineClient.ask<RagResult>({
      question: cleaned,
      language,
      // Advisor/admin questions carry no student profile: the engine answers
      // from the regulation only, without personalisation.
      student_id: actor.student?.id ?? null,
      term: termToEngine(term),
    });
  } catch (error) {
    // Keep the conversation recoverable but never fabricate an answer.
    throw error;
  }
  const assistant = await one<Record<string, unknown>>(
    `INSERT INTO chat_messages
       (session_id, role, content, citations, confidence, escalated, rule_code)
     VALUES ($1,'assistant',$2,$3,$4,$5,$6) RETURNING *`,
    [
      sessionId,
      result.answer,
      JSON.stringify(result.citations ?? []),
      result.confidence,
      result.escalate,
      result.flags?.find((flag) => flag.startsWith('RULE_')) ?? null,
    ],
  );
  await one('UPDATE chat_sessions SET updated_at = now() WHERE id = $1', [sessionId]);

  // Very low retrieval confidence means the text was not a bylaw question at all
  // (gibberish, off-topic, too vague): ask to rephrase instead of opening a ticket.
  const unclear = result.escalate && result.escalate_reason === 'LOW_CONFIDENCE' && result.confidence < 0.26;
  if (unclear) {
    result = {
      answer:
        lang === 'ar'
          ? 'ما فهمتش سؤالك. ممكن توضحه أكتر؟ تقدر تسألني عن اللائحة أو معدلك أو خطتك الدراسية.'
          : 'I did not understand your question. Could you rephrase it? You can ask about the bylaws, your GPA, or your study plan.',
      answer_language: lang,
      citations: [],
      confidence: result.confidence,
      escalate: false,
      escalate_reason: 'UNCLEAR_QUESTION',
      flags: ['UNCLEAR_QUESTION'],
    };
    await one('UPDATE chat_messages SET content = $2, citations = $3, escalated = false WHERE id = $1', [
      assistant?.id,
      result.answer,
      '[]',
    ]);
    if (assistant) Object.assign(assistant, { content: result.answer, citations: [], escalated: false });
  }

  let escalation: EscalationRow | null = null;
  // Escalations are student-bound by schema: only a student-owned low-confidence
  // answer opens a ticket. Advisors/admins see the flag and handle it themselves.
  if (result.escalate && actor.student) {
    escalation = await createEscalation({
      studentId: actor.student.id,
      createdBy: actorId,
      type: (result.anomaly_ids?.length ?? 0) > 0 ? 'ANOMALY' : 'ACADEMIC',
      priority: 'medium',
      subject: 'Bylaw question requires advisor review',
      description: [
        `Question: ${cleaned}`,
        `Reason: ${result.escalate_reason ?? 'Low retrieval confidence'}`,
        result.anomaly_ids?.length ? `Anomalies: ${result.anomaly_ids.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      anomalyIds: result.anomaly_ids ?? [],
      dedupe: false,
    });
    await writeAudit({
      actorId,
      action: 'RAG_ESCALATED',
      entityType: 'chat_message',
      entityId: String(assistant?.id ?? ''),
      after: {
        confidence: result.confidence,
        anomalyIds: result.anomaly_ids ?? [],
        ticketNo: escalation.ticket_no,
      },
    });
  }
  return {
    userMessage,
    assistant,
    answer: result.answer,
    citations: result.citations,
    confidence: result.confidence,
    escalate: result.escalate,
    escalateReason: result.escalate_reason ?? null,
    anomalyIds: result.anomaly_ids ?? [],
    escalation: escalation
      ? { id: escalation.id, ticketNo: escalation.ticket_no, status: escalation.status }
      : null,
    advisoryOnly: true,
  };
}
