const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require('node:path').join(__dirname, '../index.html'), 'utf8');

function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, 'Missing source section: ' + startMarker);
  return source.slice(start, end);
}

const normalizeSource = section('function minaNormalizePersianTypos(value)', 'function minaBuildReply(raw)');
const normalizeContext = {
  appData: { services: [] },
  minaTransliterateFinglish: value => String(value || '')
};
vm.runInNewContext(normalizeSource + '\nthis.normalizeName = minaNormalizePersianTypos;', normalizeContext);

assert.equal(normalizeContext.normalizeName('آسیه'), 'آسیه',
  'Persian alef-madda in a customer name must never be flattened');
assert.equal(normalizeContext.normalizeName('مینا'), 'مینا',
  'Customer names must remain unchanged by command typo correction');
assert.equal(normalizeContext.normalizeName('فرداا'), 'فردا',
  'Command typo correction must continue to work');

const renameSource = section('function minaHasExplicitExistingAppointmentReference(value)', 'function minaClassifyAppointmentIntent(value)');
const intentSource = section('function minaClassifyAppointmentIntent(value)', 'function minaTryManageAppointment(raw)');
const intentContext = {
  minaCleanText: value => String(value || '').replace(/[\s\u200c]+/g, ' ').trim(),
  minaNormalizeDigits: value => String(value || '')
};
vm.runInNewContext(renameSource + '\n' + intentSource + '\nthis.classify = minaClassifyAppointmentIntent;', intentContext);
const renameContext = {
  minaCleanText: value => String(value || '').replace(/[\s\u200c]+/g, ' ').trim(),
  minaNormalizeDigits: value => String(value || '')
};
vm.runInNewContext(renameSource + '\nthis.hasExisting = minaHasExplicitExistingAppointmentReference; this.isRename = minaIsExplicitAppointmentRename;', renameContext);
const spouseConversation = 'این نوبتی که برای یکشنبه ۶ دی ساعت ۳ ثبت کردی به نام مژده نژاد محرمی ثبت کن';
const dateParserSource = section('function minaExtractJalaliDateFromText(value)', 'function minaHasExplicitExistingAppointmentReference(value)');
const dateParserContext = {
  minaCleanText: value => String(value || '').replace(/[\s\u200c]+/g, ' ').trim(),
  minaNormalizeDigits: value => String(value || '').replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))),
  getTodayKey: () => '1405-10-04',
  jalaliMonthDays: (year, month) => month <= 6 ? 31 : month <= 11 ? 30 : 29,
  pad2: value => String(value).padStart(2, '0')
};
vm.runInNewContext(dateParserSource + '\nthis.extractDate = minaExtractJalaliDateFromText;', dateParserContext);
assert.equal(dateParserContext.extractDate(spouseConversation), '1405-10-06',
  'The exact Jalali source appointment date in the spouse conversation must parse as 1405-10-06');

const clockParserSource = section('function minaParseReminderClock(raw)', 'function minaFindReferencedAppointment(raw)');
const clockParserContext = {
  minaCleanText: value => String(value || '').replace(/[\s\u200c]+/g, ' ').trim(),
  minaExpandSpokenTime: value => String(value || '').replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))),
  minaNormalizeDigits: value => String(value || '').replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))),
  minaPersianNumberValue: value => ({ 'یک':1, 'یه':1, 'دو':2, 'سه':3, 'چهار':4, 'پنج':5, 'شش':6, 'هفت':7, 'هشت':8, 'نه':9, 'ده':10 }[value] ?? Number(value)),
  pad2: value => String(value).padStart(2, '0')
};
vm.runInNewContext(clockParserSource + '\nthis.parseClock = minaParseReminderClock;', clockParserContext);
assert.equal(clockParserContext.parseClock(spouseConversation), '03:00',
  'The exact source appointment time in the spouse conversation must parse as 03:00');
assert.equal(renameContext.hasExisting(spouseConversation), true,
  'The spouse conversation must explicitly reference an already-created appointment');
assert.equal(renameContext.isRename(spouseConversation), true,
  'A name correction ending in «ثبت کن» must be recognized as rename, not a new booking');
assert.equal(renameContext.isRename('نوبت به اسم آسیه برای فردا ساعت ۱۷ ثبت کن'), false,
  'A normal new booking must not be classified as a rename');

const intentCases = [
  ['مژده رو از تقویم بردار', 'isDelete'],
  ['نوبت مژده رو حذف کن', 'isDelete'],
  ['دیگه نمی‌تونه بیاد، نوبتش رو کنسل کن', 'isCancel'],
  ['نوبت مژده رو ببر برای فردا', 'isMove'],
  ['ساعتش رو عوض کن', 'isMove'],
  ['وقت مژده رو بنداز پنجشنبه', 'isMove'],
  ['جابجاش کن', 'isMove']
];
for (const [phrase, expected] of intentCases) {
  assert.equal(intentContext.classify(phrase)[expected], true,
    'Mina must understand natural appointment instruction: ' + phrase);
}

const bookingParserSource = section('function minaBuildReply(raw)', 'if (/فردا/.test(t)');
assert.match(bookingParserSource, /const nameMatches = Array\.from\(q\.matchAll/,
  'New customer names must be extracted from the spelling-preserving text, not comparison-normalized text');
assert.match(bookingParserSource, /const explicitClientName = original\.match/,
  'The «به اسم آسیه» path must preserve the exact customer name');
assert.match(bookingParserSource, /t\.includes\(minaCleanText\(name\)\.toLowerCase\(\)\)/,
  'Existing names must compare canonically while retaining their saved spelling');

const maskSource = section('function minaBuildCloudSafeCommand(message)', 'function minaNeedsCloudUnderstanding(message)');
const maskContext = {
  appData: { clientProfiles: {}, appointments: [] },
  minaNormalizePersianTypos: normalizeContext.normalizeName,
  minaTransliterateFinglish: value => String(value || '')
};
vm.runInNewContext(maskSource + '\nthis.buildSafe = minaBuildCloudSafeCommand;', maskContext);

for (const phrase of ['برای آسیه فردا ساعت ۱۷ نوبت ثبت کن', 'به اسم آسیه نوبت ثبت کن']) {
  const safe = maskContext.buildSafe(phrase);
  assert.match(safe.message, /\[CLIENT_1\]/,
    'New customer name must be masked before cloud routing: ' + phrase);
  assert.doesNotMatch(safe.message, /آسیه/,
    'Raw customer name must not be sent to the cloud: ' + phrase);
  assert.match(safe.restore(safe.message), /آسیه/,
    'The exact original customer name must be restored locally: ' + phrase);
}

const learningSource = section('function minaLearningStore()', 'function minaBuildRecentConversationContext(maxChars = 5200)');
const learningContext = {
  appData: { minaLearningMemory: { version: 1, corrections: [], preferences: [], updatedAt: 0 } },
  saveData: () => { learningContext.saved = (learningContext.saved || 0) + 1; }
};
vm.runInNewContext(learningSource + '\nthis.learn = minaLearnFromUserMessage; this.learningText = minaBuildLearningContext; this.resolveLearnedName = minaResolveLearnedClientName;', learningContext);
assert.equal(learningContext.learn('اسم درستش آسیه است، نه اسیه'), true,
  'An explicit customer-name correction must be learned');
assert.equal(learningContext.resolveLearnedName('اسیه'), 'آسیه',
  'The learned correct spelling must be applied in future bookings');
assert.match(learningContext.learningText(), /آسیه/,
  'The learned correction must be available to later AI turns');
assert.equal(learningContext.learn('از این به بعد تاریخ شمسی رو رعایت کن'), true,
  'A durable user preference must be learned');
assert.match(learningContext.learningText(), /تاریخ شمسی/,
  'The durable preference must remain in persistent learning context');
assert.ok(learningContext.saved >= 2,
  'Learning must persist to the app data store');
const relativeDateSource = section('function minaParseRelativeJalaliDate(text, baseKey)', 'function minaTryManageAppointment(raw)');
const relativeDateContext = {
  minaCleanText: value => String(value || '').replace(/[\s\u200c]+/g, ' ').trim(),
  minaPersianNumberValue: value => ({ 'یک':1, 'یه':1, 'دو':2, 'سه':3, 'چهار':4, 'پنج':5, 'شش':6, 'هفت':7, 'هشت':8, 'نه':9, 'ده':10 }[value] ?? Number(value)),
  getTodayKey: () => '1405-09-07',
  addDaysToJalaliKey: (base, days) => base + '+' + days
};
vm.runInNewContext(relativeDateSource + '\nthis.parseRelativeDate = minaParseRelativeJalaliDate;', relativeDateContext);

assert.equal(relativeDateContext.parseRelativeDate('هفته بعد', '1405-09-07'), '1405-09-07+7');
assert.equal(relativeDateContext.parseRelativeDate('یک هفته دیگه', '1405-09-07'), '1405-09-07+7');
assert.equal(relativeDateContext.parseRelativeDate('دو هفته آینده', '1405-09-07'), '1405-09-07+14');
assert.equal(relativeDateContext.parseRelativeDate('سه روز دیگه', '1405-09-07'), '1405-09-07+3');
assert.equal(relativeDateContext.parseRelativeDate('365 روز بعد', '1405-09-07'), '1405-09-07+365');
assert.equal(relativeDateContext.parseRelativeDate('365 روز پیش', '1405-09-07'), '1405-09-07+-365');
assert.equal(relativeDateContext.parseRelativeDate('یک هفته پیش', '1405-09-07'), '1405-09-07+-7');
assert.equal(relativeDateContext.parseRelativeDate('366 روز بعد', '1405-09-07'), null);
assert.equal(relativeDateContext.parseRelativeDate('53 هفته پیش', '1405-09-07'), null);

assert.equal(relativeDateContext.parseRelativeDate('فردا', '1405-09-07'), null,
  'Explicit tomorrow remains handled by the existing exact-date branch');

assert.match(source, /else newDate = minaParseRelativeJalaliDate\(text, getTodayKey\(\)\)/,
  'Appointment edits must use the relative Jalali date parser');
assert.match(source, /minaLearningMemory: parsed\.minaLearningMemory/,
  'Mina learning memory must migrate and persist with local app data');
assert.match(source, /minaBuildLearningContext\(\)/,
  'Confirmed user corrections and preferences must be supplied to the conversation router');
assert.match(source, /minaLearnFromUserMessage\(message\)/,
  'Mina must learn from explicit user corrections during chat');
assert.match(source, /minaResolveLearnedClientName\(cleanClientName/,
  'Previously corrected customer-name spellings must be applied to later bookings');
assert.match(source, /const cleanClientName = value =>/,
  'Booking name extraction must strip prepositions from customer names');
assert.match(source, /const isRename = .*?;\s*return \{ isDelete, isCancel, isDone, isMove, isRename \}/s,
  'An explicit «به نام ...» correction must be treated as an appointment rename');
assert.match(source, /isMove \|\| isRename \|\|/,
  'Appointment rename intent must pass the appointment mutation gate');
assert.match(source, /isDone && !isRename\) return null/,
  'A rename ending in «ثبت کن» must not be misrouted as a new booking');
assert.match(source, /نام همان نوبت از/,
  'Mina must confirm that the selected appointment name, not a new appointment, was changed');
assert.match(source, /pronounAppointmentMutationFollowup[\s\S]*?pronounAppointmentFollowup \|\| pronounAppointmentMutationFollowup/,
  'Short cancel/delete/edit follow-ups must resolve through the last selected appointment');
assert.match(source, /const pronounAppointmentMutationFollowup = !hasAppointmentWord && !!minaLastReferencedAppointmentId/,
  'An explicit customer name must override any stale last-appointment pointer');
assert.match(source, /لغو(?:ش)?/,
  'The «لغوش کن» cancellation form must be recognized');
console.log('Mina exact-name and relative-date regression tests: PASS');

assert.ok(source.includes('const explicitExistingRenameTarget = isRename && minaHasExplicitExistingAppointmentReference(text);'),
  'An explicitly referenced existing appointment must resolve by its date/time, not the new customer name');
assert.ok(source.includes('const fullNameMatches = explicitExistingRenameTarget ? [] : selectable.filter(a => {'),
  'Existing customer history must not hijack the explicitly referenced unnamed appointment');
assert.ok(source.includes('if (explicitExistingRenameTarget && (!targetDate || !targetTime)) {'),
  'An explicit rename must fail closed instead of selecting an unrelated single old appointment when date/time parsing fails');
assert.ok(source.includes("return 'updated';") && source.includes("return 'latest';"),
  'Manual web update must report whether a new content bundle was installed or the app is already current');
assert.ok(source.includes("navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });"),
  'Manual web update must wait for the service worker to take control before reporting success');
assert.ok(source.includes('nativeUpdateFallbackTimer=setTimeout'),
  'Android content update button must recover if the native bridge never calls back');
assert.ok(source.includes('AndroidApp.checkForUpdates()'),
  'Android manual update must invoke the native web-content updater without requiring an APK install');
assert.ok(source.includes('(!isMove || explicitExistingRenameTarget)'),
  'The original appointment time must still filter candidates when rename language also contains «تغییر بده»');
