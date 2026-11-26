# AIDM Backend API — جاهز للنشر على Railway

نسخة مستقلة من الباك إند (Node.js + Express + PostgreSQL) لا تحتاج أي مجلد آخر من المشروع.
كل ما يلزم لبناء الصورة وتشغيل الخدمة موجود داخل هذا المجلد.

---

## 1) محتوى المجلد

| المسار | الغرض |
|---|---|
| `Dockerfile` | صورة الإنتاج الكاملة (Node 20، بناء TypeScript، تشغيل `dist/server.js`) |
| `railway.json` | إعداد Railway: بناء من Dockerfile + فحص صحة على `/health/live` |
| `.env.example` | كل متغيرات البيئة المطلوبة، جاهزة للنسخ إلى Railway |
| `backend-api/` | كود الـ API، الاختبارات، `package-lock.json`، خط Amiri للـ PDF |
| `db/migrations/` | كل الترحيلات (تُنشئ المخطط ودور التطبيق `smart_advisor_app`) |
| `db/seeds/` | بيانات مرجعية إضافية |
| `regulation-data/` | اللائحة والملفات التي يقرأها الـ API ومحرك القواعد |
| `regulation-data/BUA-AIDM.pdf` | نسخة اللائحة الأصلية |

> لا تُغيّر أسماء `backend-api` أو `db` أو `regulation-data`، لأن `Dockerfile` ينسخ منها مباشرة.

---

## 2) الرفع على Railway عبر GitHub (الطريقة الموصى بها)

```bash
cd AIDM-Backend-Railway
git init -b main
git add .
git commit -m "Backend API ready for Railway"
git remote add origin https://github.com/<USERNAME>/<REPO>.git
git push -u origin main
```

ثم من لوحة Railway:

1. **New Project → Deploy from GitHub repo** واختر المستودع.
2. **Add → Database → PostgreSQL** (نفس المشروع).
3. افتح خدمة الـ API → **Variables** وانسخ القيم من `.env.example`.
4. **Settings → Networking → Generate Domain** للحصول على رابط عام.
5. أول نشر: اترك `RUN_MIGRATIONS=true` و`RUN_SEED=true`.

بعد نجاح أول نشر يمكنك جعل `RUN_MIGRATIONS=false` (الترحيلات آمنة التكرار على أي حال).

### أو عبر Railway CLI

```bash
npm i -g @railway/cli
railway login
railway init
railway up
```

---

## 3) قاعدة البيانات والصلاحيات (مهم)

المشروع يستخدم دورين:

- **`MIGRATION_DATABASE_URL`** = رابط Railway الافتراضي (دور المالك) — يُستخدم للترحيل فقط.
- **`DB_APP_PASSWORD`** = كلمة مرور قوية تُنشئ بها أول ترحيلة الدور `smart_advisor_app`.
- **`DATABASE_URL`** = نفس المضيف/المنفذ/قاعدة البيانات لكن بالدور محدود الصلاحيات:

```
postgres://smart_advisor_app:<DB_APP_PASSWORD>@<HOST>:<PORT>/railway
```

ملاحظات:

- كلمة المرور داخل الرابط يجب أن تكون **URL-safe** (أحرف/أرقام و`-` و`_` فقط) أو مُرمّزة.
- في Railway يمكن كتابة `MIGRATION_DATABASE_URL=${{Postgres.DATABASE_URL}}` كمرجع مباشر.
- إذا فشل الترحيل بسبب الصلاحيات، تأكد أن مستخدم Railway يملك صلاحية إنشاء Roles.

---

## 4) محرك القواعد (Rule Engine)

هذا المجلد يحتوي **الباك إند فقط**. محرك القواعد (Python/FastAPI) خدمة منفصلة يجب نشرها أيضًا.
في Railway استخدم الشبكة الداخلية:

```
ENGINE_URL=http://<rule-engine-service>.railway.internal:8000
ENGINE_SERVICE_TOKEN=<نفس القيمة في الخدمتين>
```

بدون محرك القواعد تعمل المصادقة والسجلات والجداول، لكن فحص الأهلية والمحادثة ومحاكاة الخطط سترجع خطأ.

---

## 5) البريد الإلكتروني

- `SMTP_HOST` فارغ ⇒ رسائل إعادة التعيين والدعوات تُكتب في اللوج فقط (بدون إرسال).
- للإرسال الحقيقي استخدم مزوّد SMTP (Resend / SendGrid / Gmail App Password) واضبط:
  `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`.

---

## 6) التخزين والملفات

نظام ملفات Railway مؤقت. لو المستخدمون سيرفعون ملفات (CSV/مستندات) يجب:

1. إضافة **Volume** للخدمة (مثلاً على `/data`).
2. ضبط `UPLOAD_DIR=/data/uploads`.

بدون Volume تُفقد الملفات المرفوعة عند كل إعادة نشر.

---

## 7) الفحص بعد النشر

| المسار | المتوقع |
|---|---|
| `GET /health/live` | `200` |
| `GET /health/ready` | `200` (يتحقق من قاعدة البيانات) |
| `GET /api/docs` | واجهة OpenAPI |

Liveness هو المسار المستخدم في `railway.json`، لذا لا تجعل `/health/ready` هو فحص الحياة (قد يفشل مؤقتًا أثناء بدء القاعدة).

---

## 8) ملاحظات أمان

- لا ترفع ملف `.env` إلى GitHub — `.gitignore` يمنعه.
- `NODE_ENV=production` مفعّل داخل الصورة: بيانات الديمو لا تُنشأ إلا بـ `SEED_DEMO=true` وكلمة مرور قوية.
- كل الأسرار (`JWT_ACCESS_SECRET`, `JWT_REFRESH_PEPPER`, `QR_SIGNING_SECRET`, `ENGINE_*`) يجب أن تكون عشوائية:

```bash
openssl rand -hex 32
```

- فعّل `COOKIE_SECURE=true` خلف HTTPS (Railway يوفّره تلقائيًا) واضبط `TRUST_PROXY=1`.

---

## 9) أوامر التشغيل محليًا (اختياري)

```bash
cd backend-api
npm ci
npm run build
# بعد ضبط .env محليًا:
npm run migrate:up
npm run seed
npm start
```
