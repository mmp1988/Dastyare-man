const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Static Android integration contract: notifications must be permitted, alarm
// receivers must survive process death/reboot, and pending alarms must be re-armed.
const androidManifest = fs.readFileSync(path.join(__dirname, '../app/src/main/AndroidManifest.xml'), 'utf8');
const androidMainActivity = fs.readFileSync(path.join(__dirname, '../app/src/main/java/app/github/mmp1988/dastyareman/MainActivity.java'), 'utf8');
const androidReminderReceiver = fs.readFileSync(path.join(__dirname, '../app/src/main/java/app/github/mmp1988/dastyareman/PersonalReminderReceiver.java'), 'utf8');
assert.match(androidManifest, /android\.permission\.POST_NOTIFICATIONS/, 'Android notification permission must be declared');
assert.match(androidManifest, /android\.permission\.SCHEDULE_EXACT_ALARM/, 'Android exact alarm permission must be declared');
assert.match(androidManifest, /android\.permission\.RECEIVE_BOOT_COMPLETED/, 'Android reboot receiver permission must be declared');
assert.match(androidManifest, /\.PersonalReminderReceiver[\s\S]*?BOOT_COMPLETED/, 'Personal reminder receiver must subscribe to BOOT_COMPLETED');
assert.match(androidReminderReceiver, /ACTION_BOOT_COMPLETED[\s\S]*?scheduleSystemAlarm/, 'Pending alarms must be restored after device reboot');
assert.match(androidReminderReceiver, /setExactAndAllowWhileIdle/, 'Exact alarms must be scheduled when Android permits them');
assert.match(androidReminderReceiver, /setAndAllowWhileIdle/, 'An inexact fallback must be scheduled when exact alarms are denied');
assert.match(androidMainActivity, /onResume\(\)[\s\S]*?PersonalReminderReceiver\.rescheduleAll\(this\)/, 'Returning to the app must re-arm pending alarms');
console.log('Android alarm integration contract: PASS');

(async () => {
  const server = spawn('python3', ['-m', 'http.server', '4173', '--bind', '127.0.0.1'], { stdio: 'ignore' });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(async () => {
        try {
          const response = await fetch('http://127.0.0.1:4173/');
          if (response.ok) { clearInterval(timer); resolve(); }
        } catch (_) {}
        if (Date.now() - started > 15000) { clearInterval(timer); reject(new Error('Local test server did not start')); }
      }, 250);
    });

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto('http://127.0.0.1:4173/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid') && typeof renderCalendar === 'function', null, { timeout: 20000 });
    // Allow the first-install Service Worker controllerchange refresh to settle before browser interactions.
    await page.waitForTimeout(1500);
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid') && typeof renderCalendar === 'function', null, { timeout: 20000 });

    // Persistent local conversation memory must survive a full page reload and restore the visible transcript.
    const previousMinaConversationHistory = await page.evaluate(() =>
      JSON.stringify(appData.minaConversationHistory || [])
    );
    await page.evaluate(() => addMinaMessage('آزمون حافظه پایدار مینا - پیام آزمایشی', 'user'));
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(error => {
      // A first-install Service Worker may trigger its own controllerchange reload
      // at the same instant as this explicit reload. Treat only that navigation race
      // as recoverable; the following readiness assertion still verifies the page.
      if (!/net::ERR_ABORTED|frame was detached/i.test(String(error && error.message || error))) throw error;
    });
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid') && Array.isArray(appData.minaConversationHistory), null, { timeout: 20000 });
    await page.waitForTimeout(500);
    const minaPersistentMemoryQA = await page.evaluate(() => ({
      persistedAfterReload: (appData.minaConversationHistory || []).some(item =>
        item.role === 'user' && item.text === 'آزمون حافظه پایدار مینا - پیام آزمایشی'
      ),
      restoredInVisibleChat: Array.from(document.querySelectorAll('#minaChatMessages .mina-bubble'))
        .some(node => node.textContent.includes('آزمون حافظه پایدار مینا - پیام آزمایشی')),
      boundedHistory: (appData.minaConversationHistory || []).length <= 80
    }));
    assert(Object.values(minaPersistentMemoryQA).every(Boolean),
      'Mina conversation memory must persist locally across reload, restore the transcript, and remain bounded: ' + JSON.stringify(minaPersistentMemoryQA));
    console.log('Mina persistent local memory:', JSON.stringify(minaPersistentMemoryQA));
    await page.evaluate(previous => {
      appData.minaConversationHistory = JSON.parse(previous);
      saveData();
      minaRenderStoredConversation();
    }, previousMinaConversationHistory);

    // Persistent memory is sent to cloud only through the existing privacy masker.
    const minaMemoryPrivacyQA = await page.evaluate(() => {
      const oldHistory = appData.minaConversationHistory;
      const oldProfiles = appData.clientProfiles;
      try {
        appData.clientProfiles = {
          'qa-memory-private': { name: 'سارا نمونه', aliases: ['مامان سارا'], records: [], conversations: [] }
        };
        appData.minaConversationHistory = [
          { role: 'user', text: 'برای سارا نمونه شماره 09123456789 را در نظر بگیر', timestamp: Date.now() }
        ];
        const context = minaBuildRecentConversationContext(5200);
        const safe = minaBuildCloudSafeCommand(context).message;
        return {
          nameMasked: !safe.includes('سارا نمونه'),
          phoneMasked: !safe.includes('09123456789'),
          contextRetained: safe.includes('برای') && safe.includes('[CLIENT_1]')
        };
      } finally {
        appData.minaConversationHistory = oldHistory;
        appData.clientProfiles = oldProfiles;
      }
    });
    assert(Object.values(minaMemoryPrivacyQA).every(Boolean),
      'Persistent conversation context must preserve intent while masking customer names and phone numbers before cloud transmission: ' + JSON.stringify(minaMemoryPrivacyQA));
    console.log('Mina memory privacy:', JSON.stringify(minaMemoryPrivacyQA));
    
    // Everyday Persian name corrections must become durable, per-installation learning.
    const minaLearningCorrectionQA = await page.evaluate(() => {
      const previous = appData.minaLearningMemory ? JSON.stringify(appData.minaLearningMemory) : null;
      try {
        appData.minaLearningMemory = { version:1, corrections:[], preferences:[], updatedAt:0 };
        const learned = minaLearnFromUserMessage('اسمش آسیه‌ست، نه اسیه');
        const resolved = minaResolveLearnedClientName('اسیه');
        const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}').minaLearningMemory;
        const persisted = !!stored?.corrections?.some(item => item.kind === 'customer-name' && item.from === 'اسیه' && item.to === 'آسیه');
        appData.minaLearningMemory = null;
        loadData();
        const restored = minaResolveLearnedClientName('اسیه');
        return { learned, resolvedCorrectly:resolved === 'آسیه', persisted, restoredAfterReload:restored === 'آسیه' };
      } finally {
        if (previous) appData.minaLearningMemory = JSON.parse(previous);
        else appData.minaLearningMemory = { version:1, corrections:[], preferences:[], updatedAt:0 };
        saveData();
      }
    });
    assert(Object.values(minaLearningCorrectionQA).every(Boolean),
      'Mina must learn colloquial Persian customer-name corrections and retain them in verified local storage: ' + JSON.stringify(minaLearningCorrectionQA));
    console.log('Mina colloquial correction learning:', JSON.stringify(minaLearningCorrectionQA));

    const minaWorkspaceCapabilityQA = await page.evaluate(() => {
      const context = minaBuildWorkspaceCapabilityContext();
      return {
        calendar: context.includes('تقویم/نوبت'),
        clients: context.includes('پرونده مشتری'),
        personalAndAppointmentReminders: context.includes('یادآوری شخصی') && context.includes('هشدار متصل به نوبت'),
        automaticRepair: context.includes('پیگیری خودکار ترمیم'),
        notebookAndTodos: context.includes('دفتر کار') && context.includes('چک‌لیست'),
        messagesAndSettings: context.includes('پیام‌ها') && context.includes('تنظیمات'),
        liveCounts: context.includes('مشتریان=') && context.includes('نوبت‌های فعال=')
      };
    });
    assert(Object.values(minaWorkspaceCapabilityQA).every(Boolean),
      'Mina must receive a live map of the actual salon workspace and distinguish reminder types: ' + JSON.stringify(minaWorkspaceCapabilityQA));
    console.log('Mina workspace capability map:', JSON.stringify(minaWorkspaceCapabilityQA));
    const minaDateTimeQA = await page.evaluate(() => {
      const clock = minaTryAnswerDateTimeQuestion('الان ساعت چنده؟');
      const weekday = minaTryAnswerDateTimeQuestion('امروز چند شنبه است؟');
      const tomorrow = minaTryAnswerDateTimeQuestion('فردا چه تاریخی می‌شه؟');
      return {
        clockAnswered: typeof clock === 'string' && /ساعت [۰-۹]{2}:[۰-۹]{2}/u.test(clock),
        weekdayAnswered: typeof weekday === 'string' && /امروز .+ است/u.test(weekday),
        tomorrowAnswered: typeof tomorrow === 'string' && /فردا .+ است/u.test(tomorrow),
        dateTimeInScope: minaIsSalonScopeRequest('امروز چند شنبه است؟'),
        appHelpInScope: minaIsSalonScopeRequest('امکانات سایت رو توضیح بده')
      };
    });
    assert(Object.values(minaDateTimeQA).every(Boolean),
      'Mina must answer local clock/date questions and accept questions about all app features');
    console.log('Mina date/time and app scope:', JSON.stringify(minaDateTimeQA));

    // Customer memory must resolve saved aliases, retain useful service/conversation context,
    // and avoid adding phone numbers to the model context.
    const minaCustomerMemoryQA = await page.evaluate(() => {
      const oldProfiles = appData.clientProfiles;
      const oldAppointments = appData.appointments;
      const oldContextKey = minaConversationContextClientKey;
      const oldConfirm = window.confirm;
      appData.clientProfiles = {
        'qa-memory-client': {
          name: 'مینا موسوی',
          phone: '09123456789',
          aliases: ['مامان مینا'],
          records: [{ dateKey: '1405-09-01', service: 'کاشت مژه', notes: 'فرم طبیعی' }],
          conversations: [{ role: 'user', text: 'مژه‌های والیوم دوست دارم', timestamp: Date.now() }]
        }
      };
      appData.appointments = [];
      minaConversationContextClientKey = null;
      const aliasResolved = minaResolveConversationClientKey('برای مامان مینا نوبت ثبت کن') === 'qa-memory-client';
      const memory = minaBuildCustomerMemoryContext('برای مامان مینا نوبت ثبت کن');
      const memoryHasIdentity = memory.includes('مینا موسوی') && memory.includes('مامان مینا');
      const memoryHasHistory = memory.includes('کاشت مژه') && memory.includes('والیوم');
      const memoryHidesPhone = !memory.includes('09123456789');
      const safe = minaBuildCloudSafeCommand(memory);
      const cloudMasksIdentity = !safe.message.includes('مینا موسوی') && !safe.message.includes('مامان مینا');

      // A complete saved name must beat a shorter name that is only its prefix.
      appData.clientProfiles = {
        'qa-short-name': { name: 'سارا', records: [], aliases: [] },
        'qa-long-name': { name: 'سارا محمدی', records: [], aliases: [] }
      };
      const fullNamePrefersLongest = minaResolveConversationClientKey('برای سارا محمدی نوبت ثبت کن') === 'qa-long-name';
      const shortNameStillResolves = minaResolveConversationClientKey('برای سارا نوبت ثبت کن') === 'qa-short-name';

      // Two customers with the same alias must never inherit stale context or mutate one another.
      appData.clientProfiles = {
        'qa-ambiguous-one': {
          name: 'مینا موسوی', aliases: ['مامان مینا'], records: [{ dateKey: '1405-09-01', service: 'کاشت مژه' }],
          conversations: [{ role: 'user', text: 'پرونده اول', timestamp: Date.now() }]
        },
        'qa-ambiguous-two': {
          name: 'مینا رضایی', aliases: ['مامان مینا'], records: [{ dateKey: '1405-09-02', service: 'لیفت مژه' }],
          conversations: [{ role: 'user', text: 'پرونده دوم', timestamp: Date.now() }]
        }
      };
      minaConversationContextClientKey = 'qa-ambiguous-one';
      const ambiguousAliasRejected = minaResolveConversationClientKey('برای مامان مینا نوبت ثبت کن') === null;
      const ambiguousMemoryNotLeaked = minaBuildCustomerMemoryContext('برای مامان مینا نوبت ثبت کن') === '';
      const mutationReply = minaTryManageClientFromMessage('پرونده مامان مینا رو حذف کن');
      const ambiguousMutationBlocked = /چند مشتری/u.test(String(mutationReply || '')) &&
        Object.keys(appData.clientProfiles).length === 2;
      const historyReply = minaAnswerCustomerHistory('آخرین مراجعه مامان مینا کی بود؟');
      const ambiguousHistoryBlocked = /چند مشتری/u.test(String(historyReply || ''));
      minaStoreClientConversationMessage('برای مامان مینا شماره‌ش رو ثبت کن', 'user');
      const ambiguousConversationNotAttached = minaConversationContextClientKey === null &&
        appData.clientProfiles['qa-ambiguous-one'].conversations.length === 1 &&
        appData.clientProfiles['qa-ambiguous-two'].conversations.length === 1;

      appData.clientProfiles = oldProfiles;
      appData.appointments = oldAppointments;
      minaConversationContextClientKey = oldContextKey;
      window.confirm = oldConfirm;
      return {
        aliasResolved, memoryHasIdentity, memoryHasHistory, memoryHidesPhone, cloudMasksIdentity,
        fullNamePrefersLongest, shortNameStillResolves, ambiguousAliasRejected,
        ambiguousMemoryNotLeaked, ambiguousMutationBlocked, ambiguousHistoryBlocked,
        ambiguousConversationNotAttached
      };
    });
    assert(Object.values(minaCustomerMemoryQA).every(Boolean),
      'Mina must resolve the right customer, isolate ambiguous aliases, and never attach or mutate the wrong profile: ' + JSON.stringify(minaCustomerMemoryQA));
    console.log('Mina customer identity and memory:', JSON.stringify(minaCustomerMemoryQA));

    // Mina cloud/local routing must reserve cloud calls for complex salon reasoning,
    // keep straightforward appointment entry local, and never expose client PII.
    const minaHybridRoutingQA = await page.evaluate(async () => {
      const previousProfiles = appData.clientProfiles;
      appData.clientProfiles = { 'qa-client': { name:'سارا محمدی', phone:'09123456789', records:[] } };
      const safe = minaBuildCloudSafeCommand('برای سارا محمدی فردا ساعت ۱۵:۴۳ نوبت کاشت ناخن ثبت کن، شماره تماس 09123456789');
      const privateDataHidden = !safe.message.includes('سارا') && !safe.message.includes('09123456789') &&
        safe.message.includes('[CLIENT_1]') && safe.message.includes('[PHONE_1]');
      const restored = safe.restore(safe.message);
      const restoreWorks = restored.includes('سارا محمدی') && restored.includes('09123456789');
      const simpleBookingCloudFirst = minaIsClearlyLocalAction('برای سارا فردا ساعت ۵ نوبت کاشت ناخن ثبت کن') &&
        minaNeedsCloudUnderstanding('برای سارا فردا ساعت ۵ نوبت کاشت ناخن ثبت کن');
      const compoundMessage = 'نوبت قبلی سارا رو به فردا ساعت ۱۵:۴۳ جابه‌جا کن و یادآوری هم براش فعال کن';
      const complexCloud = minaNeedsCloudUnderstanding(compoundMessage);
      const compoundDiagnostics = {
        clearAction:minaIsClearlyLocalAction(compoundMessage),
        salonScope:minaIsSalonScopeRequest(compoundMessage),
        contentRequest:minaIsSalonContentRequest(compoundMessage),
        multiAction:/و\s*(?:یادآوری|حذف|لغو|ثبت|تغییر|عوض|جابجا|جابه.?جا|فعال|غیرفعال)/u.test(minaCleanText(minaExpandSpokenTime(compoundMessage)).toLocaleLowerCase('fa'))
      };
      localStorage.setItem('mina_cloud_quota_retry_at', String(Date.now() + 60000));
      const quotaCooldownFlagDetected = minaCloudQuotaCooldownActive();
      const quotaCooldownDoesNotGateCloud = !minaAskSmartBrain.toString().includes('minaCloudQuotaCooldownActive');
      localStorage.removeItem('mina_cloud_quota_retry_at');
      appData.clientProfiles = previousProfiles;
      return { privateDataHidden, restoreWorks, simpleBookingCloudFirst, complexCloud, compoundDiagnostics, quotaCooldownFlagDetected, quotaCooldownDoesNotGateCloud };
    });
    assert(Object.values(minaHybridRoutingQA).every(Boolean),
      'Mina routing must mask private data, use cloud AI as the primary online interpreter for both simple and complex requests, and not suppress new requests because of an old quota cooldown: ' + JSON.stringify(minaHybridRoutingQA));
    console.log('Mina hybrid AI routing:', JSON.stringify(minaHybridRoutingQA));

    // Regression: a single message with two sequential personal plans must
    // create two distinct reminders and must not create salon appointments.
    const minaMultiplePersonalReminderQA = await page.evaluate(() => {
      const previousReminders = appData.reminders;
      const previousAppointments = appData.appointments;
      try {
        appData.reminders = [];
        appData.appointments = [];
        const request = 'فردا برای ساعت ۷ بعد از ظهر می‌خوام برم دکتر هشدارشو الان ثبت کن بعدش ساعت ۹ می‌خوام برم آرایشگاه دو تا نوبتو برام هشدارشو ثبت کن';
        const reply = minaTrySetPersonalReminder(request);
        const expectedJalali = addDaysToJalaliKey(getTodayKey(), 1);
        const reminders = appData.reminders.slice();
        const toJalali = date => {
          const [y,m,d] = String(date || '').split('-').map(Number);
          const j = gregorianToJalali(y,m,d);
          return j[0] + '-' + pad2(j[1]) + '-' + pad2(j[2]);
        };
        return {
          exactlyTwo: reminders.length === 2,
          separateTitles: reminders.some(r => /دکتر/u.test(r.message)) &&
            reminders.some(r => /آرایشگاه/u.test(r.message)),
          noCustomerAppointment: appData.appointments.length === 0,
          bothTomorrow: reminders.length === 2 && reminders.every(r => toJalali(r.date) === expectedJalali),
          eveningTimes: reminders.map(r => r.time).sort().join(',') === '19:00,21:00',
          successReply: typeof reply === 'string' && /دکتر/u.test(reply) && /آرایشگاه/u.test(reply),
          debugTitles: reminders.map(r => r.message),
          debugReply: reply
        };
      } finally {
        appData.reminders = previousReminders;
        appData.appointments = previousAppointments;
        saveData();
        renderPersonalReminders();
      }
    });
    assert(Object.values(minaMultiplePersonalReminderQA).every(Boolean),
      'Two sequential personal plans must create two separately titled tomorrow reminders at 19:00 and 21:00, without creating customer appointments: ' + JSON.stringify(minaMultiplePersonalReminderQA));
    console.log('Mina multiple personal reminders:', JSON.stringify(minaMultiplePersonalReminderQA));

    // Regression: update the exact appointment and accept a standalone minute-level follow-up.
    const appointmentRescheduleQA = await page.evaluate(() => {
      const previousAppointments = appData.appointments;
      const previousLastId = minaLastReferencedAppointmentId;
      const testAppointment = {
        id:'qa-mina-reschedule-minute', dateKey:addDaysToJalaliKey(getTodayKey(), 90),
        time:'15:00', clientName:'شیما', service:'اصلاح مو', status:'pending'
      };
      const shortFormAppointment = {
        id:'qa-mina-short-form-reschedule', dateKey:addDaysToJalaliKey(getTodayKey(), 91),
        time:'19:00', clientName:'مینا', service:'اصلاح مو', status:'pending'
      };
      const colloquialAppointment = {
        id:'qa-mina-colloquial-reschedule', dateKey:addDaysToJalaliKey(getTodayKey(), 92),
        time:'14:00', clientName:'سارا', service:'کاشت مژه', status:'pending'
      };
      try {
        appData.appointments = [testAppointment, shortFormAppointment, colloquialAppointment];
        minaLastReferencedAppointmentId = null;
        const firstReply = minaTryManageAppointment('نوبت شیما رو بکن ۶ عصر');
        const firstTime = testAppointment.time;
        minaLastReferencedAppointmentId = testAppointment.id;
        const followupReply = minaTryManageAppointment('۱۸:۱۷');
        const followupTime = testAppointment.time;
        minaLastReferencedAppointmentId = shortFormAppointment.id;
        const shortFormCloudInterpreted = minaIsClearlyLocalAction('نوبتشو بکن ۶ عصر') && minaNeedsCloudUnderstanding('نوبتشو بکن ۶ عصر') &&
          minaIsClearlyLocalAction('نوبت سارا بسه ۶ عصر') && minaNeedsCloudUnderstanding('نوبت سارا بسه ۶ عصر');
        const shortFormReply = minaBuildReply('نوبتشو بکن ۶ عصر');
        const shortFormTime = shortFormAppointment.time;
        minaLastReferencedAppointmentId = null;
        const colloquialReply = minaBuildReply('نوبت سارا بسه ۶ عصر');
        const colloquialTime = colloquialAppointment.time;
        minaLastReferencedAppointmentId = null;
        const naturalRescheduleReply = minaBuildReply('نوبت مینا رو فردا ساعت سه و هفت دقیقه بعدازظهر کن');
        const naturalRescheduleDate = shortFormAppointment.dateKey;
        const naturalRescheduleTime = shortFormAppointment.time;
        minaLastReferencedAppointmentId = shortFormAppointment.id;
        const calendarStatusReply = minaBuildReply('چرا نوبت توی تقویم نیست؟');
        const calendarNavigatedToAppointment = selectedDateKey === shortFormAppointment.dateKey &&
          viewYear === Number(shortFormAppointment.dateKey.slice(0,4)) &&
          viewMonth === Number(shortFormAppointment.dateKey.slice(5,7));
        return {
          firstChangedToSixPM:firstTime === '18:00',
          standaloneMinuteChanged:followupTime === '18:17',
          shortFormCloudInterpreted,
          shortFormChangedToSixPM:shortFormTime === '18:00',
          colloquialChangedToSixPM:colloquialTime === '18:00',
          naturalRescheduleDateCorrect:naturalRescheduleDate === addDaysToJalaliKey(getTodayKey(),1),
          naturalRescheduleTimeCorrect:naturalRescheduleTime === '15:07',
          calendarStatusVerified:calendarStatusReply.includes('در اطلاعات برنامه ذخیره شده'),
          calendarNavigatedToAppointment,
          shortFormReply, colloquialReply, naturalRescheduleReply, calendarStatusReply,
          firstReply, followupReply
        };
      } finally {
        appData.appointments = previousAppointments;
        minaLastReferencedAppointmentId = previousLastId;
        saveData();
        renderCalendar();
        renderDaySchedule();
      }
    });
    assert(appointmentRescheduleQA.firstChangedToSixPM && appointmentRescheduleQA.standaloneMinuteChanged &&
      appointmentRescheduleQA.shortFormCloudInterpreted && appointmentRescheduleQA.shortFormChangedToSixPM &&
      appointmentRescheduleQA.colloquialChangedToSixPM && appointmentRescheduleQA.naturalRescheduleDateCorrect &&
      appointmentRescheduleQA.naturalRescheduleTimeCorrect && appointmentRescheduleQA.calendarStatusVerified &&
      appointmentRescheduleQA.calendarNavigatedToAppointment,
      'Mina must route short and colloquial Persian appointment edits, parse spoken hour/minute with afternoon correctly, move the exact named appointment, and navigate the calendar to its saved date: ' + JSON.stringify(appointmentRescheduleQA));
    console.log('Mina appointment reschedule:', JSON.stringify(appointmentRescheduleQA));

    // Historical booking regression across month-name, past-relative and personalized reminder dates.
    const historicalBookingQA = await page.evaluate(() => {
      const oldAppointments = appData.appointments;
      const oldProfiles = appData.clientProfiles;
      const oldReminders = appData.reminders;
      const oldSettings = appData.settings;
      const oldLastId = minaLastReferencedAppointmentId;
      const oldSelectedDate = selectedDateKey;
      const oldViewYear = viewYear;
      const oldViewMonth = viewMonth;
      try {
        appData.appointments = [];
        appData.clientProfiles = {};
        appData.reminders = [];
        appData.settings = { ...oldSettings, repairReminderDays: 18, repairReminderTime: '10:15', repairReminderEnabled: true };
        minaLastReferencedAppointmentId = null;
        const replyAban = minaBuildReply('برای مینا موسوی مطلق ۱۸ آبان ماه گذشته نوبت کاشت مژه ثبت کن');
        const replyMehr = minaBuildReply('برای سارا ۲۰ مهر ماه نوبت لیفت مژه ثبت کن');
        const replyRelative = minaBuildReply('برای نازنین ۳ روز پیش نوبت فیشیال ثبت کن');
        const aban = appData.appointments.find(a => a.clientName === 'مینا موسوی مطلق');
        const mehr = appData.appointments.find(a => a.clientName === 'سارا');
        const relative = appData.appointments.find(a => a.clientName === 'نازنین');
        const noLookupError = !/هیچ نوبتی برای این کار پیدا نکردم/u.test(replyAban + replyMehr + replyRelative);
        const exactDates = aban?.dateKey === '1405-08-18' && mehr?.dateKey === '1405-07-20' &&
          relative?.dateKey === addDaysToJalaliKey(getTodayKey(), -3);
        const exactServices = aban?.service === 'کاشت مژه' && mehr?.service === 'لیفت مژه' && relative?.service === 'فیشیال';
        const completed = [aban, mehr, relative].every(a => a?.status === 'done');
        const profilesLinked = [aban, mehr, relative].every(a => !!a?.clientId &&
          Object.values(appData.clientProfiles).some(p => p.clientId === a.clientId));
        const reminder = appData.reminders.find(r => r.appointmentId === aban?.id && r.kind === 'automatic-repair');
        const reminderJalali = reminder?.date ? (() => { const p=reminder.date.split('-').map(Number); const j=gregorianToJalali(p[0],p[1],p[2]); return j[0]+'-'+pad2(j[1])+'-'+pad2(j[2]); })() : '';
        const reminderFromOriginalDate = reminderJalali === '1405-09-06' && reminder?.appointmentDateKey === '1405-08-18';
        const reminderUsesPersonalization = reminder?.daysAfter === 18 && reminder?.time === '10:15';
        const soundChoices = ['classic','gentle','digital','bell','short','long','custom'].every(v =>
          Array.from(document.querySelectorAll('#settingAlarmSound option')).some(o => o.value === v));
        const soundActions = !!document.querySelector('#settingAlarmSound[onchange*="previewAlarmSoundChoice"]') &&
          Array.from(document.querySelectorAll('button[onclick*="previewAlarmSoundChoice"]')).length > 0 &&
          Array.from(document.querySelectorAll('button[onclick*="saveAlarmSoundChoice"]')).length > 0;
        return {
          createdExactlyThree: appData.appointments.length === 3,
          noLookupError,
          exactDates,
          exactServices,
          completed,
          profilesLinked,
          reminderFromOriginalDate,
          reminderUsesPersonalization,
          soundChoices,
          soundActions,
          todayKey: getTodayKey(),
          replyAban,
          replyMehr,
          replyRelative,
          reminderJalali
        };
      } finally {
        appData.appointments = oldAppointments;
        appData.clientProfiles = oldProfiles;
        appData.reminders = oldReminders;
        appData.settings = oldSettings;
        minaLastReferencedAppointmentId = oldLastId;
        selectedDateKey = oldSelectedDate;
        viewYear = oldViewYear;
        viewMonth = oldViewMonth;
        saveData();
        renderCalendar();
        renderDaySchedule();
        renderClientsTab();
      }
    });
    assert(historicalBookingQA.createdExactlyThree && historicalBookingQA.noLookupError &&
      historicalBookingQA.exactDates && historicalBookingQA.exactServices &&
      historicalBookingQA.completed && historicalBookingQA.profilesLinked &&
      historicalBookingQA.reminderFromOriginalDate && historicalBookingQA.reminderUsesPersonalization &&
      historicalBookingQA.soundChoices && historicalBookingQA.soundActions,
      'Past tense, relative dates, personalized repair reminders, and two-step alarm sound controls must work: ' + JSON.stringify(historicalBookingQA));
    console.log('Historical booking and reminder regression:', JSON.stringify(historicalBookingQA));

    // The redesigned appointment form must expose and persist an editable Jalali visit date.
    const appointmentDateFormQA = await page.evaluate(() => {
      selectedDateKey = getTodayKey();
      openApptModal();
      const field = document.getElementById('apptDate');
      const initialDate = field?.value || '';
      const target = addDaysToJalaliKey(getTodayKey(), 3);
      field.value = toPersianDigits(target.replace(/-/g, '/'));
      const accepted = updateAppointmentDate(true);
      const updatedDate = selectedDateKey;
      field.value = '۱۴۰۵/۱۳/۴۰';
      const invalidRejected = !updateAppointmentDate(false);
      closeModal('apptModal');
      return {
        visible: !!field && !!document.querySelector('label[for="apptDate"]'),
        initialDateMatchesSelectedDay: initialDate === toPersianDigits(getTodayKey().replace(/-/g, '/')),
        validDateAccepted: accepted && updatedDate === target,
        invalidDateRejected: invalidRejected
      };
    });
    assert(appointmentDateFormQA.visible && appointmentDateFormQA.initialDateMatchesSelectedDay &&
      appointmentDateFormQA.validDateAccepted && appointmentDateFormQA.invalidDateRejected,
      'Appointment form must show its default Jalali date, accept a changed date, and reject invalid dates');

    // Birthday deletion removes only the birthday date and its own reminder;
    // the customer profile and appointments must remain untouched.
    page.once('dialog', dialog => dialog.accept());
    const birthdayDeleteQA = await page.evaluate(() => {
      const key = clientKeyFromFields('09120001122', 'مشتری تست تولد');
      appData.clientProfiles = appData.clientProfiles || {};
      appData.clientProfiles[key] = { name:'مشتری تست تولد', phone:'09120001122', birthDate:'1370-05-21', birthdayAlertYear:'1405', records:[] };
      appData.appointments = appData.appointments || [];
      appData.appointments.push({ id:'qa-birthday-preserve-appt', dateKey:getTodayKey(), time:'17:15', clientName:'مشتری تست تولد', phone:'09120001122', service:'کاشت ناخن', status:'pending' });
      appData.reminders = appData.reminders || [];
      appData.reminders.push({ id:'qa-birthday-reminder', date:getTodayKey(), time:'09:00', message:'یادآوری تولد آزمایشی', birthdayClientKey:key, birthdayYear:1405 });
      renderClientBirthdays();
      deleteClientBirthday(key);
      return {
        birthDate:appData.clientProfiles[key].birthDate,
        profileExists:!!appData.clientProfiles[key],
        appointmentExists:appData.appointments.some(a=>a.id==='qa-birthday-preserve-appt'),
        birthdayReminderExists:appData.reminders.some(a=>a.id==='qa-birthday-reminder')
      };
    });
    assert.strictEqual(birthdayDeleteQA.birthDate, '', 'Birthday deletion must clear only the birth date');
    assert(birthdayDeleteQA.profileExists, 'Birthday deletion must preserve the customer profile');
    assert(birthdayDeleteQA.appointmentExists, 'Birthday deletion must preserve customer appointments');
    assert(!birthdayDeleteQA.birthdayReminderExists, 'Birthday deletion must cancel the birthday reminder');
    console.log('Birthday deletion safety:', JSON.stringify(birthdayDeleteQA));

    // Custom services support edit and delete without rewriting historical appointments.
    const serviceEditQA = await page.evaluate(() => {
      appData.services = [{ id:'qa-service-edit', name:'خدمت آزمایشی' }];
      appData.appointments = appData.appointments || [];
      appData.appointments.push({ id:'qa-service-history', dateKey:getTodayKey(), time:'12:00', clientName:'مشتری تاریخی', service:'خدمت آزمایشی', status:'done' });
      renderServicesTab();
      return { row:document.getElementById('customServicesList')?.textContent || '', history:appData.appointments.find(a=>a.id==='qa-service-history')?.service };
    });
    assert(serviceEditQA.row.includes('ویرایش') && serviceEditQA.row.includes('حذف'), 'Custom service row must expose edit and delete actions');
    assert.strictEqual(serviceEditQA.history, 'خدمت آزمایشی', 'Service management must preserve historical appointment text');
    page.once('dialog', dialog => { assert.strictEqual(dialog.type(), 'prompt'); dialog.accept('خدمت آزمایشی جدید'); });
    await page.evaluate(() => editCustomService('qa-service-edit'));
    const renamedService = await page.evaluate(() => appData.services.find(s=>s.id==='qa-service-edit')?.name);
    assert.strictEqual(renamedService, 'خدمت آزمایشی جدید', 'Custom service edit must save the new title');

    // Responsive integration audit across phone, tablet and desktop viewports.
    const responsiveFailures = [];
    for (const width of [320, 360, 390, 430, 768, 1024, 1366]) {
      await page.setViewportSize({ width, height: width < 500 ? 800 : 900 });
      for (const tab of ['calendar', 'notebook', 'clients', 'messages', 'mina', 'settings']) {
        await page.evaluate(tabName => {
          document.querySelectorAll('.tab-section').forEach(section => section.classList.remove('active'));
          document.getElementById('tab-' + tabName)?.classList.add('active');
          document.querySelectorAll('.nav-item').forEach(button => button.classList.toggle('active', button.getAttribute('onclick')?.includes("'" + tabName + "'")));
        }, tab);
        const layout = await page.evaluate(() => {
          const width = document.documentElement.clientWidth;
          const docWidth = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
          const outside = [...document.querySelectorAll('button, input, select, textarea, .card')]
            .filter(el => {
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') return false;
              const rect = el.getBoundingClientRect();
              if (!rect.width || !rect.height) return false;
              // Horizontal filter rows are allowed to scroll when not in compact wrap mode.
              if (el.closest('.filter-pills') && getComputedStyle(el.closest('.filter-pills')).overflowX === 'auto') return false;
              return rect.left < -2 || rect.right > width + 2;
            }).slice(0, 4).map(el => ({ tag:el.tagName, id:el.id, cls:String(el.className).slice(0,40) }));
          return { width, docWidth, outside };
        });
        if (layout.docWidth > width + 1 || layout.outside.length) responsiveFailures.push({ width, tab, ...layout });
      }
    }

    // Measure the customer file sheet at compact phone, standard phone,
    // tablet and desktop widths without mutating customer data.
    for (const width of [320, 360, 390, 430, 768, 1366]) {
      await page.setViewportSize({ width, height: width < 500 ? 800 : 900 });
      const profileLayout = await page.evaluate(() => {
        const backdrop = document.getElementById('clientProfileModal');
        backdrop.classList.add('open');
        const modal = backdrop.querySelector('.modal-box');
        const rect = modal.getBoundingClientRect();
        const viewportWidth = document.documentElement.clientWidth;
        const footerButtons = [...document.querySelectorAll('#clientShareActions button')].map(b => {
          const r = b.getBoundingClientRect();
          return { text:b.textContent.trim(), left:r.left, right:r.right, height:r.height };
        });
        const result = { width:viewportWidth, modalLeft:rect.left, modalRight:rect.right,
          modalWidth:rect.width, modalScrollWidth:modal.scrollWidth, modalClientWidth:modal.clientWidth,
          footerButtons };
        backdrop.classList.remove('open');
        return result;
      });
      if (profileLayout.modalLeft < -1 || profileLayout.modalRight > width + 1 ||
          profileLayout.modalWidth <= 0 || profileLayout.modalScrollWidth > profileLayout.modalClientWidth + 2 ||
          profileLayout.footerButtons.some(b => b.left < -1 || b.right > width + 1 || b.height < 38)) {
        responsiveFailures.push({ width, tab:'client-profile', ...profileLayout });
      }
    }
    assert.deepStrictEqual(responsiveFailures, [], 'Responsive layout overflow or clipped controls detected: ' + JSON.stringify(responsiveFailures));
    console.log('Responsive layout audit:', JSON.stringify({ widths:[320,360,390,430,768,1024,1366], tabs:6, profile:true, failures:responsiveFailures.length }));

    // Top-to-bottom hierarchy audit for all six visible pages. The main action
    // on each page must appear before secondary tools, with no duplicate tab.
    const sixPageHierarchyQA = await page.evaluate(() => {
      const ids = [...document.querySelectorAll('main > .tab-section')].map(el => el.id.replace('tab-',''));
      const nav = [...document.querySelectorAll('.bottom-nav .nav-item')].map(el => el.textContent.trim());
      const position = (root, selector) => {
        const node = root.querySelector(selector);
        return node ? [...root.querySelectorAll('*')].indexOf(node) : -1;
      };
      const home = document.getElementById('tab-calendar');
      const clients = document.getElementById('tab-clients');
      const mina = document.getElementById('tab-mina');
      const notebook = document.getElementById('tab-notebook');
      const messages = document.getElementById('tab-messages');
      const settings = document.getElementById('tab-settings');
      const ordered = (root, selectors) => {
        const values = selectors.map(sel => position(root, sel));
        return values.every((v,i) => v >= 0 && (i === 0 || v > values[i-1]));
      };
      switchTab('settings', document.getElementById('navSettings'));
      const settingsOpensAtContact = settings.classList.contains('active') &&
        !home.classList.contains('active') && settings.firstElementChild?.id === 'officialContactCard' &&
        !settings.contains(document.getElementById('allAppointmentsPanel'));
      switchTab('calendar', document.getElementById('navCalendar'));
      return {
        pageOrder:ids.join(',') === 'calendar,clients,mina,notebook,messages,settings',
        settingsOpensAtContact,
        navCount:nav.length === 6 && ['خانه','مشتریان','مینا','یادداشت‌ها','پیام‌ها','شخصی‌سازی'].every((label,i) => nav[i].includes(label)),
        noDuplicateAppointmentsPage:!document.getElementById('tab-appointments') && !!home?.contains(document.getElementById('allAppointmentsPanel')),
        homePriority:ordered(home,['#homeWelcomeCard','.home-appointment-stats','.cal-header','#smartDashboard','#selectedDateLabel','#allAppointmentsPanel']),
        clientsPriority:ordered(clients,['#clientsListContainer','#clientBirthdaysCard','#customServicesList']),
        minaPriority:ordered(mina,['.mina-hero','.mina-chat-card','.mina-suggestions']),
        notebookPriority:ordered(notebook,['#notesListContainer','#todoListContainer','#personalReminderList']),
        messagesPriority:ordered(messages,['#customerMessageType','#customerMessagePreview','.mina-suggestions']),
        settingsPriority:ordered(settings,['#officialContactCard','.mina-personalize-card','#settingAppPin','#appDirectUrlText']),
        noFloatingDuplicateActions:!document.getElementById('fabMenu') && !document.querySelector('.fab-btn'),
        minaConfidentVoice:!mina.textContent.includes('رفیق کوچولوت') && mina.textContent.includes('دستیار هوشمند')
      };
    });
    assert(Object.values(sixPageHierarchyQA).every(Boolean),
      'Six-page top-to-bottom hierarchy or duplicate-section audit failed: ' + JSON.stringify(sixPageHierarchyQA));
    console.log('Six-page hierarchy:', JSON.stringify(sixPageHierarchyQA));

    // Customer directory must show each client's nearest upcoming appointment
    // date and exact time directly on the customer row, without opening the profile.
    const customerAppointmentSummary = await page.evaluate(() => {
      const today = getTodayKey();
      const clientName = 'مینا تست فهرست';
      const phone = '09129998877';
      const key = clientKeyFromFields(phone, clientName);
      appData.clientProfiles = appData.clientProfiles || {};
      appData.clientProfiles[key] = { name:clientName, phone, records:[] };
      appData.appointments = [
        { id:'qa-client-next-later', dateKey:today, time:'18:20', clientName, phone, service:'رنگ مو', status:'pending' },
        { id:'qa-client-next-first', dateKey:today, time:'16:43', clientName, phone, service:'کوتاهی مو', status:'pending' },
        { id:'qa-client-canceled', dateKey:today, time:'15:00', clientName, phone, service:'لغوشده', status:'canceled' },
        { id:'qa-client-done', dateKey:today, time:'14:00', clientName, phone, service:'انجام‌شده', status:'done' }
      ];
      renderClientsTab();
      const card = [...document.querySelectorAll('#clientsListContainer > div')].find(el => el.textContent.includes(clientName));
      return {
        found:!!card,
        visibleText:card?.textContent || '',
        expectedDate:formatJalaliFull(today),
        expectedTime:toPersianDigits('16:43'),
        laterTime:toPersianDigits('18:20')
      };
    });
    assert(customerAppointmentSummary.found, 'Customer must appear in the customer directory');
    assert(customerAppointmentSummary.visibleText.includes(customerAppointmentSummary.expectedDate), 'Customer row must show the appointment date');
    assert(customerAppointmentSummary.visibleText.includes(customerAppointmentSummary.expectedTime), 'Customer row must show the exact nearest appointment time');
    assert(customerAppointmentSummary.visibleText.includes('کوتاهی مو'), 'Customer row must show the nearest appointment service');
    assert(!customerAppointmentSummary.visibleText.includes('لغوشده') && !customerAppointmentSummary.visibleText.includes('انجام‌شده'), 'Canceled and completed appointments must not appear as upcoming');
    console.log('Customer appointment summary:', JSON.stringify(customerAppointmentSummary));
    
    // A dated appointment must create/link a customer profile; the customer directory
    // sorts by the next upcoming booking and exposes an independent VIP marker/filter.
    const customerBookingAndVipQA = await page.evaluate(() => {
      appData.clientProfiles = {};
      appData.appointments = [];
      const appointment = {
        id:'qa-profile-linked-booking', dateKey:addDaysToJalaliKey(getTodayKey(), 2),
        time:'11:30', clientName:'مشتری دارای نوبت', phone:'', status:'pending'
      };
      const key = ensureClientProfileForAppointment(appointment);
      appData.appointments.push(appointment);
      const linkedProfile = appData.clientProfiles[key];
      const linked = !!linkedProfile && !!appointment.clientId && appointment.clientId === linkedProfile.clientId;

      const nearKey = clientKeyFromFields('', 'مشتری نزدیک');
      const farKey = clientKeyFromFields('', 'مشتری دور');
      getClientProfile(nearKey).name = 'مشتری نزدیک';
      getClientProfile(farKey).name = 'مشتری دور';
      appData.appointments.push(
        { id:'qa-near-appt', dateKey:addDaysToJalaliKey(getTodayKey(),1), time:'09:00', clientName:'مشتری نزدیک', clientId:getClientProfile(nearKey).clientId, status:'pending' },
        { id:'qa-far-appt', dateKey:addDaysToJalaliKey(getTodayKey(),8), time:'09:00', clientName:'مشتری دور', clientId:getClientProfile(farKey).clientId, status:'pending' }
      );
      renderClientsTab();
      const cards = [...document.querySelectorAll('#clientsListContainer > div')];
      const nearIndex = cards.findIndex(el=>el.textContent.includes('مشتری نزدیک'));
      const farIndex = cards.findIndex(el=>el.textContent.includes('مشتری دور'));
      toggleClientVip(nearKey);
      const vipSaved = getClientProfile(nearKey).vip === true;
      const vipSelect = document.getElementById('advancedClientSegment');
      if (vipSelect) { vipSelect.value='vip'; renderClientsTab(); }
      const vipOnly = [...document.querySelectorAll('#clientsListContainer > div')].every(el=>el.textContent.includes('مشتری نزدیک'));
      return { linked, nearBeforeFar:nearIndex >= 0 && farIndex >= 0 && nearIndex < farIndex, vipSaved, vipOnly };
    });
    assert(customerBookingAndVipQA.linked, 'A named dated booking must create and link a customer profile');
    assert(customerBookingAndVipQA.nearBeforeFar, 'Customer directory must sort by nearest upcoming appointment');
    assert(customerBookingAndVipQA.vipSaved && customerBookingAndVipQA.vipOnly, 'VIP marker and VIP-only filter must persist and work');
    console.log('Customer booking and VIP:', JSON.stringify(customerBookingAndVipQA));


    // End-to-end browser persistence: create an appointment through the real form,
    // reload, edit it, reload, then delete it and reload again. Its linked repair
    // reminder must be recalculated on edit and cancelled on deletion.
    const appointmentReloadQA = await page.evaluate(() => {
      const previousSettings = { ...appData.settings };
      const targetDate = addDaysToJalaliKey(getTodayKey(), 10);
      appData.settings = { ...appData.settings, repairReminderDays: 7, repairReminderTime: '10:15', repairReminderEnabled: true };
      selectedDateKey = targetDate;
      openApptModal();
      document.getElementById('apptClientName').value = 'مشتری پایداری پس از بارگذاری';
      document.getElementById('apptPhone').value = '09120000077';
      document.getElementById('apptTime').value = '09:30';
      document.getElementById('apptService').value = 'کاشت مژه';
      document.getElementById('apptNotes').value = 'آزمایش ماندگاری';
      document.getElementById('apptAlarm').value = '15';
      document.getElementById('apptStatus').value = 'pending';
      saveAppointment();
      const created = appData.appointments.find(a => a.clientName === 'مشتری پایداری پس از بارگذاری');
      const reminder = created && appData.reminders.find(r => r.id === 'repair_' + created.id);
      return {
        created: !!created,
        id: created?.id || '',
        dateKey: created?.dateKey || '',
        initialReminder: !!reminder && reminder.appointmentDateKey === targetDate &&
          reminder.daysAfter === 7 && reminder.time === '10:15' && reminder.enabled === true,
        previousSettings
      };
    });
    assert(appointmentReloadQA.created && appointmentReloadQA.initialReminder,
      'Appointment form must create a linked repair reminder before reload: ' + JSON.stringify(appointmentReloadQA));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(id => typeof appData !== 'undefined' && !!appData.appointments?.some(a => a.id === id), appointmentReloadQA.id, { timeout: 15000 });
    const afterCreateReload = await page.evaluate(id => {
      const a = appData.appointments.find(x => x.id === id);
      const r = appData.reminders.find(x => x.id === 'repair_' + id);
      return !!a && !!r && a.clientName === 'مشتری پایداری پس از بارگذاری' &&
        a.dateKey === r.appointmentDateKey && r.daysAfter === 7 && r.time === '10:15' && r.enabled === true;
    }, appointmentReloadQA.id);
    assert(afterCreateReload, 'Created appointment and its reminder must survive a full page reload');

    const editReloadQA = await page.evaluate(id => {
      openApptModal(id);
      document.getElementById('apptTime').value = '11:42';
      document.getElementById('apptService').value = 'لیفت مژه';
      document.getElementById('apptNotes').value = 'ویرایش بعد از بارگذاری';
      saveAppointment();
      const a = appData.appointments.find(x => x.id === id);
      const r = appData.reminders.find(x => x.id === 'repair_' + id);
      return {
        edited: !!a && a.time === '11:42' && a.service === 'لیفت مژه' && a.notes === 'ویرایش بعد از بارگذاری',
        reminderStillLinked: !!r && r.appointmentId === id && r.appointmentDateKey === a?.dateKey &&
          r.daysAfter === 7 && r.time === '10:15' && r.enabled === true
      };
    }, appointmentReloadQA.id);
    assert(editReloadQA.edited && editReloadQA.reminderStillLinked,
      'Editing an appointment must update only requested fields and preserve its linked repair reminder');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(id => typeof appData !== 'undefined' && appData.appointments?.some(a => a.id === id && a.time === '11:42'), appointmentReloadQA.id, { timeout: 15000 });
    const afterEditReload = await page.evaluate(id => {
      const a = appData.appointments.find(x => x.id === id);
      const r = appData.reminders.find(x => x.id === 'repair_' + id);
      return !!a && a.time === '11:42' && a.service === 'لیفت مژه' &&
        !!r && r.appointmentId === id && r.enabled === true;
    }, appointmentReloadQA.id);
    assert(afterEditReload, 'Edited appointment and reminder link must survive a second reload');

    const deleteReloadQA = await page.evaluate(({ id, previousSettings }) => {
      window.confirm = () => true;
      deleteAppointment(id);
      const a = appData.appointments.find(x => x.id === id);
      const r = appData.reminders.find(x => x.id === 'repair_' + id);
      appData.settings = { ...appData.settings, ...previousSettings };
      saveData();
      return {
        appointmentRemoved: !a,
        reminderCancelled: !!r && r.cancelled === true && r.enabled === false
      };
    }, { id: appointmentReloadQA.id, previousSettings: appointmentReloadQA.previousSettings });
    assert(deleteReloadQA.appointmentRemoved && deleteReloadQA.reminderCancelled,
      'Deleting an appointment must cancel only its linked repair reminder');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid'));
    const afterDeleteReload = await page.evaluate(id => ({
      appointmentStillAbsent: !appData.appointments.some(a => a.id === id),
      reminderStillCancelled: appData.reminders.some(r => r.id === 'repair_' + id && r.cancelled && !r.enabled)
    }), appointmentReloadQA.id);
    assert(afterDeleteReload.appointmentStillAbsent && afterDeleteReload.reminderStillCancelled,
      'Deleted appointment and cancelled reminder state must remain consistent after reload');
    console.log('Appointment create/edit/delete reload lifecycle:', JSON.stringify({
      created: appointmentReloadQA.created,
      afterCreateReload,
      edited: editReloadQA.edited,
      afterEditReload,
      deleted: deleteReloadQA.appointmentRemoved,
      afterDeleteReload
    }));

    // Seed local data, then prove the installed Service Worker can reopen the app offline.
    await page.evaluate(() => {
      appData.appointments = [{ id:'qa-offline-seed', dateKey:getTodayKey(), time:'09:00', clientName:'آزمایش آفلاین', phone:'09120000000', service:'تست', price:0, deposit:0, status:'pending' }];
      saveData();
    });
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 20000 });
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid'), null, { timeout: 15000 });
    const offline = await page.evaluate(() => ({
      online: navigator.onLine,
      seed: appData.appointments.some(a => a.id === 'qa-offline-seed'),
      stored: JSON.parse(localStorage.getItem('dastyare_man_final_v7') || '{}').appointments?.some(a => a.id === 'qa-offline-seed')
    }));
    assert.strictEqual(offline.online, false, 'Browser must be offline during offline smoke test');
    assert(offline.seed && offline.stored, 'App and local data must remain available offline');
    await context.setOffline(false);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid'));

    const minaInteractionUI = await page.evaluate(() => {
      const tabs = document.querySelector('.appointment-type-switch');
      const dayCard = document.getElementById('dayAppointmentsBody')?.closest('.card');
      const filterRemoved = !document.getElementById('toggleFollowupFilterBtn');
      const tabsInDayCard = !!tabs && !!dayCard && tabs.closest('.card') === dayCard;
      const labelsUpdated = !document.body.innerText.includes('فقط ترمیم‌ها') &&
        !document.body.innerText.includes('نوبت‌های ترمیم') &&
        document.body.innerText.includes('نوبت‌های بعدی');
      const chips = document.querySelectorAll('.mina-quick-actions button').length;
      setMinaMode('professional');
      const professional = appData.settings.minaMode === 'professional' &&
        document.getElementById('minaModeProfessional').getAttribute('aria-pressed') === 'true';
      setMinaMode('fast');
      const fast = appData.settings.minaMode === 'fast' &&
        document.getElementById('minaModeFast').getAttribute('aria-pressed') === 'true';
      setMinaMode('friendly');
      const friendly = appData.settings.minaMode === 'friendly' &&
        document.getElementById('minaModeFriendly').getAttribute('aria-pressed') === 'true';
      const oldAppointments=appData.appointments,oldProfiles=appData.clientProfiles;
      const smartKey='qa-smart-overview';
      appData.clientProfiles={[smartKey]:{name:smartKey,notes:'ترجیح مشتری برای رنگ طبیعی',records:[{id:'qa-history',dateKey:getTodayKey(),service:'رنگ مو'}]}};
      appData.appointments=[{id:'qa-next',dateKey:addDaysToJalaliKey(getTodayKey(),3),time:'13:27',clientName:smartKey,service:'کوتاهی مو',status:'pending',appointmentType:'followup'}];
      renderClientSmartOverview(smartKey);
      const overviewText=document.getElementById('clientSmartOverviewContent').textContent;
      const overviewContentOk=overviewText.includes('نوبت بعدی')&&overviewText.includes('کوتاهی مو')&&overviewText.includes('رنگ مو')&&overviewText.includes('ترجیح مشتری برای رنگ طبیعی');
      appData.appointments=oldAppointments;appData.clientProfiles=oldProfiles;
      return {filterRemoved,tabsInDayCard,labelsUpdated,quickActionCount:chips,professional,fast,friendly,overviewAvailable:typeof renderClientSmartOverview==='function',overviewContentOk};
    });
    assert(minaInteractionUI.filterRemoved, 'The obsolete only-follow-ups filter must be removed');
    assert(minaInteractionUI.tabsInDayCard, 'Primary and next-appointment lists must appear below the selected-day schedule in the same card');
    assert(minaInteractionUI.labelsUpdated, 'All user-facing appointment-type labels must use next appointment, not repair');
    assert(minaInteractionUI.quickActionCount >= 4, 'Mina chat must offer interactive quick-action prompts');
    assert(minaInteractionUI.professional && minaInteractionUI.fast && minaInteractionUI.friendly, 'Mina must support three persistent conversation modes');
    assert(minaInteractionUI.overviewAvailable, 'Customer smart overview must combine next appointment, service history and notes');
    assert(minaInteractionUI.overviewContentOk, 'Customer smart overview must display the next booking, previous services and customer notes together');

    // Mina Persian natural-language booking: clear commands save immediately,
    // with or without a client name; ask only when a required detail is missing.
    const minaBookingResult = await page.evaluate(() => {
      appData.appointments = [];
      minaPendingBooking = null;
      const noNameReply = minaBuildReply('برای پس فردا ۲ بعد از ظهر نوبت کاشت مژه رو ثبت کن');
      const noName = appData.appointments[0];
      const noNameOk = !!noName && noName.clientNameMissing === true &&
        noName.time === '14:00' && noName.service.includes('کاشت مژه') &&
        !String(noName.clientName).includes('پس');
      appData.appointments = [];
      minaPendingBooking = null;
      const namedReply = minaBuildReply('برای مینا پس فردا ۲ ظهر نوبت کاشت مژه ثبت کن');
      const named = appData.appointments[0];
      const namedOk = !!named && named.clientName === 'مینا' &&
        named.time === '14:00' && named.service.includes('کاشت مژه') && !minaPendingBooking;
      appData.appointments = [];
      minaPendingBooking = null;
      const prepositionNameReply = minaBuildReply('برای مینا فردا ساعت ۱۷ نوبت کاشت مژه ثبت کن');
      const prepositionName = appData.appointments[0];
      const prepositionNameOk = !!prepositionName && prepositionName.clientName === 'مینا' &&
        !prepositionName.clientName.includes('برای') && prepositionName.time === '17:00' &&
        /مشتری: مینا/.test(prepositionNameReply);

      appData.appointments = [];
      minaPendingBooking = null;
      const debug365Raw = 'برای مینا ۳۶۵ روز پیش ساعت ۱۰ نوبت کاشت مژه ثبت کن';
      const debug365Normalized = minaNormalizePersianTypos(minaStripPrefix(minaNormalizeDigits(debug365Raw)));
      const debug365Text = minaCleanText(debug365Normalized).toLowerCase();
      const debug365DateGuard = /(?:امروز|فردا|پس\s*فردا|در تاریخ|تاریخ|شنبه|یکشنبه|دوشنبه|سه.?شنبه|چهارشنبه|پنجشنبه|جمعه|دیروز|پریروز|پارسال|سال\s*(?:قبل|گذشته)|(?:\d+|یک|یه|دو|سه|چهار|پنج|شش|هفت|هشت|نه|ده|یازده|دوازده|سی)\s*(?:روز|هفته|ماه|ساعت|دقیقه)\s*(?:پیش|قبل|گذشته|بعد|دیگه|دیگر)|ماه\s*(?:پیش|قبل|گذشته|بعد|دیگه|دیگر))/u.test(debug365Text);
      const debug365RelativeDateExpression = /(?:\d{1,3}|یک|یه|دو|سه|چهار|پنج|شش|هفت|هشت|نه|ده|یازده|دوازده|سی|سیصد|چهارصد|پانصد|ششصد|هفتصد|هشتصد|نهصد)\s*(?:روز|هفته)\s*(?:پیش|قبل|گذشته|بعد|دیگه|دیگر)/u.test(minaNormalizeDigits(debug365Text));      const past365Reply = minaBuildReply(debug365Raw);
      const past365 = appData.appointments[0];
      const past365Ok = !!past365 && past365.dateKey === addDaysToJalaliKey(getTodayKey(), -365) &&
        past365.clientName === 'مینا' && past365.status === 'done' && /مینا/.test(past365Reply);
      appData.appointments = [];
      minaPendingBooking = null;
      const future365Reply = minaBuildReply('برای مینا ۳۶۵ روز بعد ساعت ۱۰ نوبت کاشت مژه ثبت کن');
      const future365 = appData.appointments[0];
      const future365Ok = !!future365 && future365.dateKey === addDaysToJalaliKey(getTodayKey(), 365) &&
        future365.clientName === 'مینا' && future365.status === 'pending' && /مینا/.test(future365Reply);
      appData.appointments = [];
      minaPendingBooking = null;
      const outside365Reply = minaBuildReply('برای مینا ۳۶۶ روز بعد ساعت ۱۰ نوبت کاشت مژه ثبت کن');
      const outside365Ok = appData.appointments.length === 0 &&
        /۳۶۵ روز/.test(outside365Reply);

      appData.appointments = [];
      minaPendingBooking = null;
      const alefNameReply = minaBuildReply('برای آسیه پس فردا ساعت ۲ ظهر نوبت کاشت مژه ثبت کن');
      const alefName = appData.appointments[0];
      const alefNameOk = !!alefName && alefName.clientName === 'آسیه' &&
        alefName.time === '14:00' && alefName.service.includes('کاشت مژه') &&
        /آسیه/.test(alefNameReply);
      appData.appointments = [];
      minaPendingBooking = null;
      const explicitAlefNameReply = minaBuildReply('برای پس فردا ساعت ۱۴ نوبت کاشت مژه به اسم آسیه ثبت کن');
      const explicitAlefName = appData.appointments[0];
      const explicitAlefNameOk = !!explicitAlefName && explicitAlefName.clientName === 'آسیه' &&
        explicitAlefName.time === '14:00' && /آسیه/.test(explicitAlefNameReply);

      appData.appointments = [];
      minaLastReferencedAppointmentId = null;
      const cancelTargetReply = minaBuildReply('برای فردا ساعت ۴ بعدازظهر برای آسیه نوبت لیفت مژه ثبت کن');
      const cancelTarget = appData.appointments[0];
      const weekMoveReply = minaBuildReply('نوبتش رو ببر هفته بعد');
      const expectedWeekDate = addDaysToJalaliKey(getTodayKey(), 7);
      const weekMoveOk = !!cancelTarget && cancelTarget.dateKey === expectedWeekDate &&
        /همان نوبت/.test(weekMoveReply);
      const cancelFollowupReply = minaBuildReply('کنسلش کن');
      const cancelFollowupOk = !!cancelTarget && cancelTarget.status === 'canceled' &&
        /لغو شد/.test(cancelFollowupReply);

      appData.appointments = [];
      minaLastReferencedAppointmentId = null;
      minaBuildReply('برای فردا ساعت ۵ عصر برای مینا نوبت لیفت ابرو ثبت کن');
      const deleteTarget = appData.appointments[0];
      const deleteFollowupReply = minaBuildReply('حذفش کن');
      const deleteFollowupOk = !!deleteTarget &&
        !appData.appointments.some(item => item.id === deleteTarget.id) &&
        /از تقویم حذف شد/.test(deleteFollowupReply);

      appData.appointments = [];
      minaPendingBooking = null;
      minaConversationBooking = null;
      const fullNameBookingReply = minaBuildReply('برای فردا ساعت ۱۸:۴۵ دقیقه نوبت کاشت مژه را به مینا موسوی مطلق بده');
      const fullNameBooking = appData.appointments[0];
      const fullNameBookingOk = !!fullNameBooking &&
        fullNameBooking.clientName === 'مینا موسوی مطلق' &&
        fullNameBooking.time === '18:45' &&
        fullNameBooking.service.includes('کاشت مژه') &&
        fullNameBooking.dateKey > getTodayKey() &&
        /نوبتت ثبت شد/.test(fullNameBookingReply) &&
        !minaPendingBooking;
      const repeatedFullNameReply = minaBuildReply('برای فردا ساعت ۱۸:۴۵ دقیقه نوبت کاشت مژه را به مینا موسوی مطلق بده');
      const repeatedFullNameBlocked = appData.appointments.filter(a =>
        a.dateKey === fullNameBooking.dateKey && a.time === '18:45' &&
        a.clientName === 'مینا موسوی مطلق' && a.service.includes('کاشت مژه')).length === 1 &&
        /تکراری|از قبل ثبت/.test(repeatedFullNameReply);

      appData.appointments = [];
      const naturalTomorrowReply = minaBuildReply('برای فردا ساعت ۴ بعد از ظهر نوبت لیفت مژه انجام بده');
      const naturalTomorrow = appData.appointments[0];
      const naturalTomorrowOk = !!naturalTomorrow &&
        naturalTomorrow.dateKey > getTodayKey() &&
        naturalTomorrow.time === '16:00' &&
        naturalTomorrow.service.includes('لیفت مژه') &&
        naturalTomorrow.clientNameMissing === true &&
        /نوبتت ثبت شد/.test(naturalTomorrowReply);
      appData.appointments = [];
      minaPendingBooking = null;
      appData.appointments = [];
      minaConversationBooking = null;
      const spokenTimeReply = minaBuildReply('برای فردا پنج و نیم بعد از ظهر نوبت لیفت ابرو را ثبت کن');
      const spokenTimeAppt = appData.appointments[0];
      const spokenTimeOk = !!spokenTimeAppt && spokenTimeAppt.time === '17:30' &&
        spokenTimeAppt.service.includes('لیفت ابرو') && minaIsAssistantAppointment(spokenTimeAppt);
      appData.appointments = [];
      minaConversationBooking = null;
      const exactUserCommandReply = minaBuildReply('برای فردا ساعت ۵:۳۰ بعد از ظهر برای مینا لیفت ابرو را ثبت کن');
      const exactUserCommandAppt = appData.appointments[0];
      const exactUserCommandOk = !!exactUserCommandAppt && exactUserCommandAppt.clientName === 'مینا' &&
        exactUserCommandAppt.time === '17:30' && exactUserCommandAppt.service.includes('لیفت ابرو') &&
        minaIsAssistantAppointment(exactUserCommandAppt) && /نوبتت ثبت شد/.test(exactUserCommandReply);
      appData.appointments = [];
      appData.appointments = [];
      minaLastReferencedAppointmentId = null;
      const contextBookingReply = minaBuildReply('برای فردا ساعت ۴ بعدازظهر برای سارا نوبت کاشت ناخن ثبت کن');
      const contextBooking = appData.appointments[0];
      const contextFollowupReply = minaBuildReply('نه، ساعتش ۴ و ۲۰ دقیقه باشه');
      const contextualEditOk = !!contextBooking && contextBooking.time === '16:20' && appData.appointments.length === 1 && minaLastReferencedAppointmentId === contextBooking.id && /همان نوبت/.test(contextFollowupReply);
      appData.appointments = [];
      minaLastReferencedAppointmentId = null;
      const broadBeautyReply = minaBuildReply('برای فردا ۲ بعد از ظهر برای مینا برای کوتاهی مو نوبت بده');
      const broadBeautyAppt = appData.appointments[0];
      const broadBeautyServiceOk = !!broadBeautyAppt && broadBeautyAppt.clientName === 'مینا' &&
        broadBeautyAppt.time === '14:00' && broadBeautyAppt.service.includes('کوتاهی مو') &&
        minaIsAssistantAppointment(broadBeautyAppt) && /نوبتت ثبت شد/.test(broadBeautyReply);
      appData.appointments = [];
      minaConversationBooking = null;
      const firstTurnReply = minaBuildReply('برای فردا نوبت لیفت ابرو ثبت کن');
      const followupReply = minaBuildReply('برای ساعت پنج و نیم بعد از ظهر');
      const followupAppt = appData.appointments[0];
      const conversationalFollowupOk = /ساعت/.test(firstTurnReply) && !!followupAppt &&
        followupAppt.time === '17:30' && followupAppt.service.includes('لیفت ابرو') &&
        followupAppt.createdBy === 'mina';
      selectedDateKey = followupAppt ? followupAppt.dateKey : getTodayKey();
      renderDaySchedule();
      const calendarSourceLabelOk = document.getElementById('dayAppointmentsBody').innerHTML.includes('ثبت با مینا');
      appData.appointments = [];
      minaConversationBooking = null;
      const missingTimeReply = minaBuildReply('برای پس فردا نوبت کاشت مژه ثبت کن');
      const missingTimeOk = appData.appointments.length === 0 &&
        /ساعت/.test(missingTimeReply) && !!minaConversationBooking;
      return { debug365Normalized, debug365Text, debug365DateGuard, debug365RelativeDateExpression, prepositionNameOk, past365Ok, future365Ok, outside365Ok, past365Reply, past365, future365Reply, future365, outside365Reply, repeatedFullNameBlocked, fullNameBookingOk, fullNameBookingReply, fullNameBooking, contextualEditOk, contextBookingReply, contextFollowupReply, noNameOk, namedOk, alefNameOk, explicitAlefNameOk, explicitAlefNameReply, explicitAlefName, weekMoveOk, cancelFollowupOk, deleteFollowupOk, naturalTomorrowOk, spokenTimeOk, exactUserCommandOk, broadBeautyServiceOk, broadBeautyReply, broadBeautyAppt, exactUserCommandReply, exactUserCommandAppt, spokenTimeReply, conversationalFollowupOk, firstTurnReply, followupReply, calendarSourceLabelOk, missingTimeOk, noNameReply, namedReply, missingTimeReply };
    });
    console.log('Mina regression details:', JSON.stringify(minaBookingResult));
    assert(minaBookingResult.noNameOk, 'Mina must save a no-name booking immediately and parse date/time/service');
    assert(minaBookingResult.namedOk, 'Mina must save a named booking immediately without confirmation');
    assert(minaBookingResult.prepositionNameOk, 'The preposition «برای» must never be stored as part of the customer name');
    assert(minaBookingResult.past365Ok, 'Mina must save an appointment exactly 365 days in the past with completed status');
    assert(minaBookingResult.future365Ok, 'Mina must save an appointment exactly 365 days in the future');
    assert(minaBookingResult.outside365Ok, 'Mina must reject dates beyond the 365-day supported horizon');
    assert(minaBookingResult.alefNameOk, 'Mina must preserve the exact «آسیه» spelling in a natural booking');
    assert(minaBookingResult.explicitAlefNameOk, 'Mina must preserve the exact «آسیه» spelling after «به اسم»');
    assert(minaBookingResult.weekMoveOk, 'Mina must move the selected appointment to one week after today');
    assert(minaBookingResult.cancelFollowupOk, 'Mina must cancel the last selected appointment on «کنسلش کن»');
    assert(minaBookingResult.deleteFollowupOk, 'Mina must delete the last selected appointment on «حذفش کن»');
    assert(minaBookingResult.fullNameBookingOk, 'Mina must immediately save a full-name lash booking for tomorrow at 18:45 from the exact natural Persian phrasing');
    assert(minaBookingResult.repeatedFullNameBlocked, 'Repeating the same natural-language booking must not create a second appointment');
    assert(minaBookingResult.naturalTomorrowOk, 'Mina must understand “انجام بده” and save tomorrow 4 PM lash-lift booking without a client name');
    assert(minaBookingResult.spokenTimeOk, 'Mina must parse Persian spoken half-hour times and tag the appointment as assistant-created');
    assert(minaBookingResult.exactUserCommandOk, 'Mina must parse the exact natural-language command with 5:30 PM and client name after the date');
    assert(minaBookingResult.broadBeautyServiceOk, 'Mina must book general beauty salon services such as haircut and extract the client name');
    assert(minaBookingResult.conversationalFollowupOk, 'Mina must carry booking context into a time-only follow-up turn');
    assert(minaBookingResult.contextualEditOk, 'Mina must interpret a short time correction as an edit to the appointment just created, without creating a duplicate');
    assert(minaBookingResult.calendarSourceLabelOk, 'Calendar day schedule must visibly label Mina-created appointments');
    assert(minaBookingResult.missingTimeOk, 'Mina must ask only for a missing required time');
    // Realistic multi-turn Persian flow: create a customer under a familiar alias,
    // attach a phone in a later message, book in two turns, then edit by pronoun.
    const minaMultiTurnPersianQA = await page.evaluate(() => {
      const previous = {
        profiles: appData.clientProfiles, appointments: appData.appointments,
        notes: appData.clientNotes, pending: minaPendingBooking,
        conversationBooking: minaConversationBooking,
        lastAppointment: minaLastReferencedAppointmentId,
        contextClient: minaConversationContextClientKey,
        pendingPhone: minaPendingCustomerPhone
      };
      try {
        appData.clientProfiles = {};
        appData.clientNotes = {};
        appData.appointments = [];
        minaPendingBooking = null;
        minaConversationBooking = null;
        minaLastReferencedAppointmentId = null;
        minaConversationContextClientKey = null;
        minaPendingCustomerPhone = '';
        const createReply = minaBuildReply('برای مشتری جدید مامان مینا توی قسمت مشتریان پرونده ثبت کن');
        const created = Object.entries(appData.clientProfiles).find(([,p]) => p.name === 'مامان مینا');
        const phoneReply = minaBuildReply('شماره تماس مامان مینا 09120001234 هست');
        const profileKey = created ? Object.keys(appData.clientProfiles).find(k => appData.clientProfiles[k] === created[1]) : '';
        const phoneSaved = !!profileKey && appData.clientProfiles[profileKey].phone === '09120001234';
        const firstTurn = minaBuildReply('برای فردا نوبت لیفت مژه برای مامان مینا ثبت کن');
        const secondTurn = minaBuildReply('ساعت پنج و نیم بعد از ظهر');
        const booked = appData.appointments.find(a => a.clientName === 'مامان مینا' || a.clientId === created?.[1]?.clientId);
        const multiTurnSaved = !!booked && booked.time === '17:30' &&
          booked.dateKey === addDaysToJalaliKey(getTodayKey(), 1) &&
          booked.service.includes('لیفت مژه') && booked.clientId === created?.[1]?.clientId;
        minaLastReferencedAppointmentId = booked?.id || null;
        const pronounReply = minaBuildReply('همونو تغییر بده و ساعتش رو بذار ۱۸:۲۰');
        const pronounEdited = !!booked && booked.time === '18:20' &&
          appData.appointments.filter(a => a.clientId === created?.[1]?.clientId).length === 1;
        return {
          createReply, phoneReply, firstTurn, secondTurn, pronounReply,
          profileCreated:!!created, phoneSaved, multiTurnSaved, pronounEdited,
          aliasResolves:!!profileKey && minaResolveConversationClientKey('برای مامان مینا نوبت ثبت کن') === profileKey
        };
      } finally {
        appData.clientProfiles = previous.profiles;
        appData.appointments = previous.appointments;
        appData.clientNotes = previous.notes;
        minaPendingBooking = previous.pending;
        minaConversationBooking = previous.conversationBooking;
        minaLastReferencedAppointmentId = previous.lastAppointment;
        minaConversationContextClientKey = previous.contextClient;
        minaPendingCustomerPhone = previous.pendingPhone;
        saveData();
        renderCalendar();
        renderDaySchedule();
      }
    });
    console.log('Mina multi-turn Persian workflow:', JSON.stringify(minaMultiTurnPersianQA));
    assert(minaMultiTurnPersianQA.profileCreated, 'Mina must create a customer profile from a natural Persian alias request');
    assert(minaMultiTurnPersianQA.phoneSaved, 'Mina must attach a phone number supplied in a separate message to the same customer');
    assert(minaMultiTurnPersianQA.aliasResolves, 'Mina must resolve the familiar customer name to the same profile');
    assert(minaMultiTurnPersianQA.multiTurnSaved, 'Mina must retain customer, service and date while collecting a missing time in a later message');
    assert(minaMultiTurnPersianQA.pronounEdited, 'Mina must edit the exact last-referenced appointment from «همونو ... ساعتش ...» without creating a duplicate');

    // End-to-end guard: a complete booking is interpreted by cloud AI and then saved by the local executor.
    const minaDirectBookingFlow = await page.evaluate(async () => {
      appData.appointments = [];
      minaPendingBooking = null;
      minaConversationBooking = null;
      const originalFetch = window.fetch;
      let cloudCalls = 0;
      let cloudRouteDebug = null;
      window.fetch = async (...args) => {
        cloudCalls++;
        const response = new Response(JSON.stringify({ success: true, route: { type: 'action', command: 'برای فردا ساعت ۱۸:۴۵ دقیقه نوبت کاشت مژه را به مینا موسوی مطلق بده', reply: '', review: { decision: 'approve', reviewed: true } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        try { cloudRouteDebug = await response.clone().json(); } catch (error) {}
        return response;
      };
      const input = document.getElementById('minaInput');
      input.value = 'برای فردا ساعت ۱۸:۴۵ دقیقه نوبت کاشت مژه را به مینا موسوی مطلق بده';
      try { await sendMinaMessageCore(); }
      finally { window.fetch = originalFetch; }
      const appointment = appData.appointments[0];
      const transcript = document.getElementById('minaChatMessages')?.innerText || '';
      return {
        cloudCalls,
        cloudRouteDebug,
        assistantReply: transcript,
        appointmentSaved: !!appointment && appointment.clientName === 'مینا موسوی مطلق' &&
          appointment.time === '18:45' && appointment.service.includes('کاشت مژه') &&
          appointment.dateKey > getTodayKey(),
        replyConfirmsSaved: /نوبتت ثبت شد|نوبت با موفقیت ثبت شد/.test(transcript),
        noFalseAccessDenial: !/دسترسی به سیستم ثبت نوبت|دسترسی ندارم/.test(transcript)
      };
    });
    console.log('Mina direct booking flow:', JSON.stringify(minaDirectBookingFlow));
    assert(minaDirectBookingFlow.cloudCalls === 1 && minaDirectBookingFlow.appointmentSaved &&
      minaDirectBookingFlow.replyConfirmsSaved && minaDirectBookingFlow.noFalseAccessDenial,
      'Complete appointment commands must be routed through cloud AI and then saved locally');
    // Regression: even if cloud prose falsely claims success, only the local executor may save.
    // A deterministic local path is acceptable when it saves the exact record safely.
    // «به اسم مینا یه نوبت تو قسمت مشتریان» must resolve «مینا», not «اسم مینا».
    const minaCustomerSectionBookingQA = await page.evaluate(async () => {
      const previousAppointments = appData.appointments;
      const previousProfiles = appData.clientProfiles;
      const previousPendingBooking = minaPendingBooking;
      const previousConversationBooking = minaConversationBooking;
      const previousLastAppointment = minaLastReferencedAppointmentId;
      const originalFetch = window.fetch;
      let cloudCalls = 0;
      try {
        appData.appointments = [];
        appData.clientProfiles = {};
        minaPendingBooking = null;
        minaConversationBooking = null;
        minaLastReferencedAppointmentId = null;
        window.fetch = async () => {
          cloudCalls++;
          return new Response(JSON.stringify({
            success: true,
            route: {
              type: 'action',
              command: 'برای ۶ روز دیگه به اسم مینا یه نوبت تو قسمت مشتریان ثبت کن فقط در قسمت مشتریان',
              reply: '',
              review: { decision: 'approve', reviewed: true }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
        const input = document.getElementById('minaInput');
        input.value = 'سلام برای ۶ روز دیگه به اسم مینا یه نوبت تو قسمت مشتریان ثبت کن';
        await sendMinaMessageCore();
        const appointment = appData.appointments.find(item => item && item.clientName === 'مینا');
        const profile = Object.values(appData.clientProfiles || {}).find(item => item && item.name === 'مینا');
        const transcript = document.getElementById('minaChatMessages')?.innerText || '';
        return {
          cloudCalled: cloudCalls === 1,
          exactlyOneAppointment: appData.appointments.length === 1,
          correctClientName: !!appointment && appointment.clientName === 'مینا',
          noMisnamedProfile: !Object.values(appData.clientProfiles || {}).some(item => item && item.name === 'اسم مینا'),
          customerSectionRecord: !!appointment && appointment.customerOnly === true,
          dateIsSixDaysAhead: !!appointment && appointment.dateKey === addDaysToJalaliKey(getTodayKey(), 6),
          linkedCustomerProfile: !!appointment && !!profile && !!appointment.clientId && appointment.clientId === profile.clientId,
          successReplyMatchesSavedRecord: !!appointment && /نوبتت ثبت شد|نوبت با موفقیت ثبت شد/u.test(transcript)
        };
      } finally {
        window.fetch = originalFetch;
        appData.appointments = previousAppointments;
        appData.clientProfiles = previousProfiles;
        minaPendingBooking = previousPendingBooking;
        minaConversationBooking = previousConversationBooking;
        minaLastReferencedAppointmentId = previousLastAppointment;
        saveData();
      }
    });
    console.log('Mina customer-section booking:', JSON.stringify(minaCustomerSectionBookingQA));
    assert(minaCustomerSectionBookingQA.exactlyOneAppointment && minaCustomerSectionBookingQA.correctClientName &&
      minaCustomerSectionBookingQA.noMisnamedProfile && minaCustomerSectionBookingQA.customerSectionRecord &&
      minaCustomerSectionBookingQA.dateIsSixDaysAhead && minaCustomerSectionBookingQA.linkedCustomerProfile &&
      minaCustomerSectionBookingQA.successReplyMatchesSavedRecord,
      'A customer-section booking must be saved under the exact Persian customer name and linked profile, whether the safe path is local or cloud');

    
    const minaColloquialThirteenDayBookingQA = await page.evaluate(async () => {
      const previousAppointments = appData.appointments;
      const previousProfiles = appData.clientProfiles;
      const previousPendingBooking = minaPendingBooking;
      const previousConversationBooking = minaConversationBooking;
      const previousLastAppointment = minaLastReferencedAppointmentId;
      const originalFetch = window.fetch;
      let cloudCalls = 0;
      try {
        appData.appointments = [];
        appData.clientProfiles = {};
        minaPendingBooking = null;
        minaConversationBooking = null;
        minaLastReferencedAppointmentId = null;
        window.fetch = async () => {
          cloudCalls++;
          throw new Error('Cloud should not be needed for this fully specified customer-list booking');
        };
        const input = document.getElementById('minaInput');
        input.value = 'سلام برای ۱۳ روز دیگه تو قسمت مشتریان به اسم مینا یه نوبت بده';
        await sendMinaMessageCore();
        const appointment = appData.appointments.find(item => item && item.clientName === 'مینا');
        const profile = Object.values(appData.clientProfiles || {}).find(item => item && item.name === 'مینا');
        const transcript = document.getElementById('minaChatMessages')?.innerText || '';
        return {
          noCloudDependency: cloudCalls === 0,
          exactlyOneAppointment: appData.appointments.length === 1,
          exactCustomerName: !!appointment && appointment.clientName === 'مینا',
          customerOnlyRecord: !!appointment && appointment.customerOnly === true,
          correctThirteenDayDate: !!appointment && appointment.dateKey === addDaysToJalaliKey(getTodayKey(), 13),
          linkedCustomerProfile: !!appointment && !!profile && appointment.clientId === profile.clientId,
          successOnlyAfterSave: !!appointment && /نوبتت ثبت شد/u.test(transcript)
        };
      } finally {
        window.fetch = originalFetch;
        appData.appointments = previousAppointments;
        appData.clientProfiles = previousProfiles;
        minaPendingBooking = previousPendingBooking;
        minaConversationBooking = previousConversationBooking;
        minaLastReferencedAppointmentId = previousLastAppointment;
        saveData();
      }
    });
    console.log('Mina colloquial 13-day customer booking:', JSON.stringify(minaColloquialThirteenDayBookingQA));
    assert(Object.values(minaColloquialThirteenDayBookingQA).every(Boolean),
      'Mina must save «۱۳ روز دیگه ... یه نوبت بده» in the customer section without cloud dependency');

    const minaTransientCloudRetryQA = await page.evaluate(async () => {
      const originalFetch = window.fetch;
      let cloudCalls = 0;
      try {
        window.fetch = async () => {
          cloudCalls++;
          if (cloudCalls === 1) {
            return new Response(JSON.stringify({
              success: false, code: 'AI_TEMPORARILY_UNAVAILABLE',
              error: 'سرویس هوش مصنوعی فعلاً در دسترس نیست.'
            }), { status: 503, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({
            success: true,
            route: {
              type: 'action',
              command: 'نوبت مینا را به ۱۸ آذر تغییر بده و خدمت اکستنشن مژه ساعت ۱۹:۰۰ باشد',
              reply: '',
              review: { decision: 'approve', reviewed: true }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
        const result = await minaAskSmartBrain('نوبت مینا را به ۱۸ آذر تغییر بده و خدمت اکستنشن مژه ساعت ۱۹:۰۰ باشد', 'route');
        return {
          retriedAfterTemporary503: cloudCalls === 2,
          recoveredAction: !!result && result.type === 'action',
          preservedTimeAndService: !!result && /۱۹:۰۰/u.test(result.command) && /اکستنشن مژه/u.test(result.command),
          independentReviewPassed: !!result && result.review?.reviewed === true && result.review.decision === 'approve'
        };
      } finally {
        window.fetch = originalFetch;
      }
    });
    console.log('Mina transient cloud retry:', JSON.stringify(minaTransientCloudRetryQA));
    assert(Object.values(minaTransientCloudRetryQA).every(Boolean),
      'Mina must retry a transient cloud 503 once and continue only after an approved route');

    const minaFalseCloudSuccessQA = await page.evaluate(async () => {
      const previousAppointments = appData.appointments;
      const previousProfiles = appData.clientProfiles;
      const originalFetch = window.fetch;
      try {
        appData.appointments = [];
        appData.clientProfiles = {};
        window.fetch = async () => new Response(JSON.stringify({
          success: true,
          route: { type: 'reply', reply: 'بله، نوبت مینا را ثبت کردم و ذخیره شد.' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        const input = document.getElementById('minaInput');
        input.value = 'برای ۶ روز دیگه به اسم مینا یه نوبت ثبت کن';
        await sendMinaMessageCore();
        const transcript = document.getElementById('minaChatMessages')?.innerText || '';
        return {
          noAppointmentCreated: appData.appointments.length === 0,
          noProfileCreated: Object.keys(appData.clientProfiles || {}).length === 0,
          explicitNoSuccessClaim: /هیچ نوبتی ثبت یا تغییری ذخیره نشده/u.test(transcript)
        };
      } finally {
        window.fetch = originalFetch;
        appData.appointments = previousAppointments;
        appData.clientProfiles = previousProfiles;
        saveData();
      }
    });
    console.log('Mina false cloud success guard:', JSON.stringify(minaFalseCloudSuccessQA));
    assert(Object.values(minaFalseCloudSuccessQA).every(Boolean),
      'A cloud reply that merely claims success must never mutate records or be shown as completion');

const minaAppointmentMutationFlow = await page.evaluate(async () => {
      appData.appointments = [{
        id:'qa-local-mutation', dateKey:addDaysToJalaliKey(getTodayKey(),1),
        time:'18:45', clientName:'مینا موسوی مطلق', service:'کاشت مژه', status:'pending'
      }];
      minaLastReferencedAppointmentId = null;
      const originalFetch = window.fetch;
      let cloudCalls = 0;
      const cloudResponses = [];
      window.fetch = async (...args) => { cloudCalls++; const response = new Response(JSON.stringify({ success: true, route: { type: 'action', command: 'نوبت مینا موسوی مطلق رو ساعت ۱۹:۰۰ کن', reply: '', review: { decision: 'approve', reviewed: true } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }); cloudResponses.push({ status: 200, body: await response.clone().json() }); return response; };
      const input = document.getElementById('minaInput');
      input.value = 'نوبت مینا موسوی مطلق رو ساعت ۱۹:۰۰ کن';
      try { await sendMinaMessageCore(); } finally { window.fetch = originalFetch; }
      const edited = appData.appointments.find(a => a.id === 'qa-local-mutation');
      const editSucceeded = !!edited && edited.time === '19:00';
      window.fetch = async (...args) => { cloudCalls++; const response = new Response(JSON.stringify({ success: true, route: { type: 'action', command: 'نوبت مینا موسوی مطلق رو حذف کن', reply: '', review: { decision: 'approve', reviewed: true } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }); cloudResponses.push({ status: 200, body: await response.clone().json() }); return response; };
      input.value = 'نوبت مینا موسوی مطلق رو حذف کن';
      try { await sendMinaMessageCore(); } finally { window.fetch = originalFetch; }
      return {
        cloudCalls,
        cloudResponses,
        editSucceeded,
        deleteSucceeded: !appData.appointments.some(a => a.id === 'qa-local-mutation'),
        transcript: document.getElementById('minaChatMessages')?.innerText || ''
      };
    });
    console.log('Mina appointment mutation flow:', JSON.stringify(minaAppointmentMutationFlow));
    assert(minaAppointmentMutationFlow.cloudCalls === 2 &&
      minaAppointmentMutationFlow.editSucceeded && minaAppointmentMutationFlow.deleteSucceeded,
      'Appointment edits and deletions must be routed through cloud AI and executed locally');



    // Simulate app exit: pagehide flushes in-memory data and reopening restores it.
    await page.evaluate(() => {
      appData.appointments = [{ id:'qa-exit-persist', dateKey:getTodayKey(), time:'16:30',
        clientName:'ماندگاری بعد خروج', service:'کوتاهی مو', status:'pending' }];
      window.dispatchEvent(new Event('pagehide'));
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.querySelector('#calendarGrid'));
    const exitPersistence = await page.evaluate(() => appData.appointments.some(a =>
      a.id === 'qa-exit-persist' && a.clientName === 'ماندگاری بعد خروج'));
    assert(exitPersistence, 'Appointments must survive app exit/pagehide and reopening');

    // Corrupt browser storage must recover the complete Android-private snapshot,
    // not silently start with blank data or overwrite the only good copy.
    const nativeBackupRecovery = await page.evaluate(() => {
      const snapshot = {
        appointments: [{ id:'qa-native-recovery', dateKey:getTodayKey(), time:'13:00', clientName:'بازیابی اندروید', service:'کوتاهی مو', status:'pending' }],
        notes: [{ id:'qa-native-note', title:'یادداشت پشتیبان', body:'نباید پاک شود' }],
        todos: [{ id:'qa-native-todo', text:'کار پشتیبان', done:false }],
        transactions: [], services: [], clientNotes: {}, clientProfiles: {}, settings: {}
      };
      localStorage.setItem(STORAGE_KEY, '{invalid-json');
      window.AndroidApp = { getLatestBackup: () => JSON.stringify(snapshot) };
      appData.appointments = [];
      appData.notes = [];
      appData.todos = [];
      loadData();
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      const result = {
        appointment: appData.appointments.some(a => a.id === 'qa-native-recovery'),
        note: appData.notes.some(n => n.id === 'qa-native-note'),
        todo: appData.todos.some(t => t.id === 'qa-native-todo'),
        browserRepaired: stored.appointments?.some(a => a.id === 'qa-native-recovery')
      };
      delete window.AndroidApp;
      return result;
    });
    assert(nativeBackupRecovery.appointment && nativeBackupRecovery.note &&
      nativeBackupRecovery.todo && nativeBackupRecovery.browserRepaired,
      'Corrupt browser storage must recover all user data from Android private backup');

    // Destructive checklist actions require an explicit confirmation.
    const todoDeleteGuard = await page.evaluate(() => {
      appData.todos = [{ id:'qa-delete-guard', text:'نباید خودکار حذف شود', done:false }];
      const originalConfirm = window.confirm;
      window.confirm = () => false;
      deleteTodo('qa-delete-guard');
      const keptAfterCancel = appData.todos.some(t => t.id === 'qa-delete-guard');
      window.confirm = originalConfirm;
      return keptAfterCancel;
    });
    assert(todoDeleteGuard, 'Checklist data must remain when the user cancels deletion');

    // Voice-to-Mina integration: verify the APK bridge handoff and the complete
    // transcript -> Mina command -> local appointment path in the browser harness.
    const speechBridgeResult = await page.evaluate(async () => {
      appData.appointments = [];
      minaPendingBooking = null;
      const input = document.getElementById('minaInput');
      input.value = '';
      const originalFetch = window.fetch;
      window.fetch = async () => new Response(JSON.stringify({ success: true, route: { type: 'action', command: 'برای پس فردا ساعت ۱۴ بعدازظهر نوبت کاشت مژه ثبت کن', reply: '', review: { decision: 'approve', reviewed: true } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      let nativeCall = null;
      window.AndroidApp = {
        startOfflineSpeechRecognition: (targetInputId, buttonId) => {
          nativeCall = { targetInputId, buttonId };
        }
      };
      startVoiceInput('minaInput', 'minaVoiceBtn');
      const buttonActive = document.getElementById('minaVoiceBtn').classList.contains('recording');
      window.receiveNativeSpeechResult('minaInput', 'برای پس فردا ۲ بعد از ظهر نوبت کاشت مژه رو ثبت کن');
      // The voice bridge starts the async cloud-assisted command path; wait for the local record,
      // not an arbitrary 350 ms that can expire before the model returns.
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !appData.appointments.some(a => a && a.service && a.service.includes('کاشت مژه'))) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await new Promise(resolve => setTimeout(resolve, 100));
      const appointment = appData.appointments[0];
      const result = {
        bridgeCalled: nativeCall?.targetInputId === 'minaInput' && nativeCall?.buttonId === 'minaVoiceBtn',
        buttonActive,
        bookingCreated: !!appointment && appointment.time === '14:00' &&
          appointment.service.includes('کاشت مژه') && appointment.clientNameMissing === true,
        inputCleared: input.value === ''
      };
      delete window.AndroidApp;
      window.fetch = originalFetch;
      return result;
    });
    assert(speechBridgeResult.bridgeCalled && speechBridgeResult.buttonActive &&
      speechBridgeResult.bookingCreated && speechBridgeResult.inputCleared,
      'Native speech transcript did not flow into Mina and create the requested booking');

    const minaActionsResult = await page.evaluate(() => {
      minaConversationBooking = null;
      const dateKey = getTodayKey();
      appData.appointments = [
        { id:'mina-cancel-qa', dateKey, time:'09:00', clientName:'سارا', service:'کلاسیک', status:'pending' },
        { id:'mina-done-qa', dateKey, time:'10:00', clientName:'مریم', service:'لیفت مژه', status:'pending' },
        { id:'mina-move-qa', dateKey, time:'11:00', clientName:'علی', service:'والیوم', status:'pending' }
      ];
      const cancelReply = minaBuildReply('نوبت سارا رو کنسل کن');
      const cancelOk = appData.appointments.find(a => a.id === 'mina-cancel-qa')?.status === 'canceled';
      const doneReply = minaBuildReply('نوبت مریم انجام شد');
      const doneOk = appData.appointments.find(a => a.id === 'mina-done-qa')?.status === 'done';
      const moveReply = minaBuildReply('نوبت علی رو به ساعت ۵ عصر منتقل کن');
      const moved = appData.appointments.find(a => a.id === 'mina-move-qa');
      const moveOk = moved?.time === '17:00' && moveReply.includes('همان نوبت');
      const tomorrowKey = addDaysToJalaliKey(dateKey, 1);
      appData.appointments.push({ id:'appt_mina_qa_latest', createdBy:'mina', source:'mina', dateKey:tomorrowKey,
        time:'15:07', clientName:'⚠️ نام درج نشده (قابل تکمیل)', clientNameMissing:true,
        service:'کاشت ناخن', status:'pending' });
      const unnamedMoveReply = minaBuildReply('نوبت مینا رو بکن برای ساعت ۳:۱۰ بعدازظهر');
      const unnamedMoveOk = appData.appointments.find(a => a.id === 'appt_mina_qa_latest')?.time === '15:10';
      const exactMinuteReply = minaBuildReply('نوبت مینا رو بکن برای ساعت ۳ و ۷ دقیقه بعدازظهر');
      const exactMinuteOk = appData.appointments.find(a => a.id === 'appt_mina_qa_latest')?.time === '15:07';
      const minuteMoveReply = minaBuildReply('نوبت مینا رو بذار ساعت ۱۵:۴۳');
      const minuteMoveOk = appData.appointments.find(a => a.id === 'appt_mina_qa_latest')?.time === '15:43';
      const relativeMoveReply = minaBuildReply('نوبت مینا رو ببر یک ربع به ۳ بعدازظهر');
      const relativeMoveOk = appData.appointments.find(a => a.id === 'appt_mina_qa_latest')?.time === '14:45';
      const dateMoveReply = minaBuildReply('نوبت مینا رو بنداز پس فردا');
      const dateMoveOk = appData.appointments.find(a => a.id === 'appt_mina_qa_latest')?.dateKey === addDaysToJalaliKey(dateKey,2);
      appData.appointments.push({ id:'mina-cancel-verb-qa', dateKey, time:'12:00', clientName:'الهام', service:'کاشت ناخن', status:'pending' });
      const cancelVerbReply = minaBuildReply('کنسل کردن نوبت الهام');
      const cancelVerbOk = appData.appointments.find(a => a.id === 'mina-cancel-verb-qa')?.status === 'canceled';
      const deleteReply = minaBuildReply('نوبت سارا رو پاک کن');
      const deleteOk = !appData.appointments.some(a => a.id === 'mina-cancel-qa');
      const weekReply = minaBuildReply('برنامه هفت روز آینده');
      const weekOk = typeof weekReply === 'string' && (weekReply.includes('برنامه هفت روز آینده') || weekReply.includes('نوبتی ثبت نشده'));
      return { cancelOk, doneOk, deleteOk, cancelVerbOk, moveOk, unnamedMoveOk, exactMinuteOk, minuteMoveOk, relativeMoveOk, dateMoveOk, moveReply, unnamedMoveReply, minuteMoveReply, relativeMoveReply, dateMoveReply, weekOk, weekReply, weekNormalized:minaCleanText('برنامه هفت روز آینده'), weekAppointmentCount:appData.appointments.length, cancelReply, doneReply, deleteReply };
    });
    const minaCustomerLookupAndFullNameQA = await page.evaluate(() => {
      const date = getTodayKey();
      appData.appointments = [
        { id:'qa-mina-mousavi-nail', dateKey:addDaysToJalaliKey(date,1), time:'18:00',
          clientName:'مینا موسوی', service:'کاشت ناخن', status:'pending', appointmentType:'primary' },
        { id:'qa-mina-mousavi-followup', dateKey:addDaysToJalaliKey(date,20), time:'16:43',
          clientName:'مینا موسوی', service:'ترمیم ناخن', status:'pending', appointmentType:'followup' },
        { id:'qa-other-client', dateKey:addDaysToJalaliKey(date,1), time:'17:00',
          clientName:'سارا احمدی', service:'کاشت ناخن', status:'pending' }
      ];
      const lookup = minaBuildReply('مینا موسوی نوبت ناخن داره؟');
      // Keep one appointment for this customer to make the edit target unambiguous.
      appData.appointments = appData.appointments.filter(a=>a.id!=='qa-mina-mousavi-followup');
      const changed = minaBuildReply('نوبت مینا موسوی رو برای ساعت ۱۸:۲۰ تغییر بده');
      const changedAppointment = appData.appointments.find(a=>a.id==='qa-mina-mousavi-nail');
      const otherUnchanged = appData.appointments.find(a=>a.id==='qa-other-client')?.time === '17:00';
      return {
        lookupFindsCustomer:lookup.includes('مینا موسوی'),
        lookupFindsNail:lookup.includes('کاشت ناخن'),
        lookupShowsTime:lookup.includes('18:00'),
        lookupShowsFollowup:lookup.includes('نوبت بعدی'),
        multiWordNameEdit:changedAppointment?.time==='18:20' && changed.includes('همان نوبت'),
        unrelatedCustomerUnchanged:otherUnchanged
      };
    });
    assert(Object.values(minaCustomerLookupAndFullNameQA).every(Boolean),
      'Mina must answer customer appointment questions and edit appointments by complete multi-word customer name: ' + JSON.stringify(minaCustomerLookupAndFullNameQA));
    console.log('Mina customer lookup and full-name editing:', JSON.stringify(minaCustomerLookupAndFullNameQA));

    const spokenClockUpgrade = await page.evaluate(() => ({
      spokenHourMinute: minaParseReminderClock('ساعت پانزده و چهل و سه دقیقه'),
      spokenExpansion: minaExpandSpokenTime('پانزده و چهل و سه دقیقه'),
      spokenRelativeBefore: minaParseReminderClock('بیست دقیقه به سه بعدازظهر'),
      spokenRelativeAfter: minaParseReminderClock('هفت دقیقه بعد از سه بعدازظهر'),
      midnight: minaParseReminderClock('دوازده شب'),
      invalidMinute: minaParseReminderClock('ساعت ۱۳:۶۰')
    }));
    console.log('Mina spoken clock raw results:', JSON.stringify(spokenClockUpgrade));
    assert(spokenClockUpgrade.spokenHourMinute === '15:43' && spokenClockUpgrade.spokenExpansion === '15 و 43 دقیقه', 'Mina must parse and expand compound Persian minute words without splitting the minute');
    assert(spokenClockUpgrade.spokenRelativeBefore === '14:40', 'Mina must parse spoken minute offsets before an afternoon hour');
    assert(spokenClockUpgrade.spokenRelativeAfter === '15:07', 'Mina must parse spoken minute offsets after an afternoon hour');
    assert(spokenClockUpgrade.midnight === '00:00', 'Mina must interpret twelve at night as midnight');
    assert.strictEqual(spokenClockUpgrade.invalidMinute, null, 'Mina must reject invalid minute values without changing appointments');
    console.log('Mina spoken clock upgrade:', JSON.stringify(spokenClockUpgrade));

    const minaReminderAndIranTimeQA = await page.evaluate(() => {
      const now=getIranNow();
      const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Tehran',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date());
      const field=key=>parts.find(x=>x.type===key)?.value;
      const iranClockMatches=now.getFullYear()===Number(field('year')) &&
        now.getMonth()+1===Number(field('month')) && now.getDate()===Number(field('day')) &&
        now.getHours()===Number(field('hour')) && now.getMinutes()===Number(field('minute'));
      const previousReminders=JSON.parse(JSON.stringify(appData.reminders||[]));
      minaPendingPersonalReminder=null;
      const tomorrowKey=addDaysToJalaliKey(getTodayKey(),1);
      const reply=minaTrySetPersonalReminder('یادم بنداز فردا ساعت ۱۵:۴۳ دارو بخورم');
      const saved=(appData.reminders||[]).find(x=>x&&x.source==='mina'&&x.message.includes('دارو'));
      const relativeExpectedAt=Date.now()+50*60000;
      const beforeRelativeIds=new Set((appData.reminders||[]).map(x=>x.id));
      const relativeReply=minaTrySetPersonalReminder('برای ۵۰ دقیقه دیگه آلارم تنظیم کن');
      const relativeSaved=(appData.reminders||[]).find(x=>x&&x.source==='mina'&&!beforeRelativeIds.has(x.id));
      const relativeActualAt=relativeSaved?iranDateTimeToEpoch(relativeSaved.date,relativeSaved.time):NaN;
      const minuteWordParsing =
        minaPersianNumberValue('صفر')===0 &&
        minaPersianNumberValue('بیست و یک')===21 &&
        minaPersianNumberValue('پنجاه و نه')===59 &&
        minaParseReminderClock('ساعت سه و صفر دقیقه')==='03:00' &&
        minaParseReminderClock('ساعت سه و پنجاه و نه دقیقه')==='03:59';
      const beforeRelative59Ids=new Set((appData.reminders||[]).map(x=>x.id));
      const relative59ExpectedAt=Math.ceil((Date.now()+59*60000)/60000)*60000;
      const relative59Reply=minaTrySetPersonalReminder('برای پنجاه و نه دقیقه دیگه آلارم تنظیم کن');
      const relative59Saved=(appData.reminders||[]).find(x=>x&&x.source==='mina'&&!beforeRelative59Ids.has(x.id));
      const relative59ActualAt=relative59Saved?iranDateTimeToEpoch(relative59Saved.date,relative59Saved.time):NaN;
      const beforeRelativeHourIds=new Set((appData.reminders||[]).map(x=>x.id));
      const relativeHourExpectedAt=Math.ceil((Date.now()+81*60000)/60000)*60000;
      const relativeHourReply=minaTrySetPersonalReminder('یادم بنداز یک ساعت و بیست و یک دقیقه دیگه پیگیری کنم');
      const relativeHourSaved=(appData.reminders||[]).find(x=>x&&x.source==='mina'&&!beforeRelativeHourIds.has(x.id));
      const relativeHourActualAt=relativeHourSaved?iranDateTimeToEpoch(relativeHourSaved.date,relativeHourSaved.time):NaN;
      const beforeRelativeDayIds=new Set((appData.reminders||[]).map(x=>x.id));
      const relativeDayExpectedAt=Math.ceil((Date.now()+2*86400000)/60000)*60000;
      const relativeDayReply=minaTrySetPersonalReminder('یادم بنداز دو روز دیگه');
      const relativeDaySaved=(appData.reminders||[]).find(x=>x&&x.source==='mina'&&!beforeRelativeDayIds.has(x.id));
      const relativeDayActualAt=relativeDaySaved?iranDateTimeToEpoch(relativeDaySaved.date,relativeDaySaved.time):NaN;
      const spokenReminderBeforeIds=new Set((appData.reminders||[]).map(x=>x.id));
      const spokenReminderReply=minaTrySetPersonalReminder('ساعت ۷ عصر بهم خبر بده کار دارم');
      const spokenReminderSaved=(appData.reminders||[]).find(x=>x&&x.source==='mina'&&!spokenReminderBeforeIds.has(x.id));
      const spokenReminderIsCorrect=!!spokenReminderSaved&&spokenReminderSaved.time==='19:00'&&spokenReminderSaved.message.includes('کار دارم')&&spokenReminderSaved.timezone==='Asia/Tehran';
      const editDate=jalaliKeyToGregorianDate(tomorrowKey);
      appData.reminders=[{id:'qa-personal-edit',date:editDate,time:'19:00',message:'نوبت دکتر',notified:false,enabled:true,source:'mina',timezone:'Asia/Tehran'}];
      const editReply=minaTryEditPersonalReminder('نوبت دکترم که ساعت ۷ شب بود، بکنش ساعت ۵:۳۰ بعد از ظهر');
      const editedReminder=appData.reminders.find(x=>x.id==='qa-personal-edit');
      const sameReminderEdited=appData.reminders.length===1 && !!editedReminder &&
        editedReminder.time==='17:30' && editedReminder.date===editDate &&
        editedReminder.message==='نوبت دکتر' && editedReminder.enabled===true;
      appData.reminders=[
        {id:'qa-ambiguous-1',date:editDate,time:'19:00',message:'دکتر',enabled:true,source:'mina'},
        {id:'qa-ambiguous-2',date:editDate,time:'19:00',message:'قرار',enabled:true,source:'mina'}
      ];
      const ambiguousReply=minaTryEditPersonalReminder('یادآوری ساعت ۷ شب رو بکنش ساعت ۵:۳۰ عصر');
      const ambiguousEditSafe=appData.reminders.length===2 &&
        appData.reminders.every(x=>x.time==='19:00') &&
        /مشخص|چند یادآوری/u.test(ambiguousReply||'');
      const expectedDate=jalaliKeyToGregorianDate(tomorrowKey);
      const expectedEpoch=Date.UTC(...expectedDate.split('-').map(Number).map((v,i)=>i===1?v-1:v),15,43)-210*60000;
      const actualEpoch=saved?iranDateTimeToEpoch(saved.date,saved.time):NaN;
      const routed=minaIsSalonScopeRequest('ساعت ۳ ظهر امروز آلارم بذار برام') &&
        minaIsClearlyLocalAction('ساعت ۳ ظهر امروز آلارم بذار برام') &&
        minaNeedsCloudUnderstanding('ساعت ۳ ظهر امروز آلارم بذار برام');
      appData.reminders=previousReminders;
      minaPendingPersonalReminder=null;
      return {
        iranClockMatches,
        reminderSaved:!!saved && saved.date===expectedDate && saved.time==='15:43',
        reminderMessagePreserved:!!saved && /دارو/.test(saved.message),
        iranEpochCorrect:actualEpoch===expectedEpoch,
        reminderRoutedLocally:routed,
        relativeReminderSaved:!!relativeSaved && Math.abs(relativeActualAt-relativeExpectedAt)<=60000,
        relativeReminderTextClean:!!relativeSaved && !/۵۰\\s*دقیقه/u.test(relativeSaved.message),
        relativeReminderReply:relativeReply,
        minuteWordParsing,
        relative59Saved:!!relative59Saved && Math.abs(relative59ActualAt-relative59ExpectedAt)<=60000,
        relative59Reply,
        relativeHourSaved:!!relativeHourSaved && Math.abs(relativeHourActualAt-relativeHourExpectedAt)<=60000,
        relativeHourReply,
        relativeDaySaved:!!relativeDaySaved && Math.abs(relativeDayActualAt-relativeDayExpectedAt)<=60000,
        relativeDayReply,
        spokenReminderIsCorrect,
        spokenReminderMessage:spokenReminderSaved?.message||null,
        spokenReminderTime:spokenReminderSaved?.time||null,
        spokenReminderReply,
        sameReminderEdited,
        editReply,
        ambiguousEditSafe,
        ambiguousReply,
        reply
      };
    });
    console.log('Mina Iran time and personal alarm:', JSON.stringify(minaReminderAndIranTimeQA));
    assert(minaReminderAndIranTimeQA.iranClockMatches,
      'Mina date and clock must always use Asia/Tehran regardless of device timezone');
    assert(minaReminderAndIranTimeQA.reminderSaved && minaReminderAndIranTimeQA.reminderMessagePreserved,
      'Mina must create a persisted personal reminder from a natural Persian request');
    assert(minaReminderAndIranTimeQA.iranEpochCorrect,
      'A personal alarm must be scheduled at the correct UTC instant for Iran local date and time');
    assert(minaReminderAndIranTimeQA.reminderRoutedLocally,
      'Personal alarm requests must be handled as a local executable action, not sent to cloud as plain chat');
    assert(minaReminderAndIranTimeQA.relativeReminderSaved && minaReminderAndIranTimeQA.relativeReminderTextClean,
      'Mina must schedule colloquial relative requests such as «۵۰ دقیقه دیگه» locally at the correct Iran-time instant');
    assert(minaReminderAndIranTimeQA.minuteWordParsing && minaReminderAndIranTimeQA.relative59Saved,
      'Mina must understand Persian minute values from zero through fifty-nine, including compound values and relative reminders');
    assert(minaReminderAndIranTimeQA.spokenReminderIsCorrect,
      'Mina must understand «ساعت ۷ عصر بهم خبر بده کار دارم» as a 19:00 personal reminder, using today if future or tomorrow if already passed');
    assert(minaReminderAndIranTimeQA.sameReminderEdited,
      'Mina must edit the referenced personal reminder in place, preserving its ID, date, and original message while changing only the requested time');
    assert(minaReminderAndIranTimeQA.ambiguousEditSafe,
      'Mina must ask before editing when multiple personal reminders match, and must not mutate either reminder');
    assert(minaReminderAndIranTimeQA.relativeHourSaved && minaReminderAndIranTimeQA.relativeDaySaved,
      'Mina must schedule colloquial hour-plus-minute and relative-day reminders correctly in Iran time');

    console.log('Mina action regression details:', JSON.stringify(minaActionsResult));
    assert(minaActionsResult.cancelOk && minaActionsResult.doneOk && minaActionsResult.deleteOk && minaActionsResult.cancelVerbOk && minaActionsResult.moveOk && minaActionsResult.unnamedMoveOk && minaActionsResult.exactMinuteOk && minaActionsResult.minuteMoveOk && minaActionsResult.relativeMoveOk && minaActionsResult.dateMoveOk && minaActionsResult.weekOk,
      'Mina must edit exact minutes and dates, cancel/delete/complete only the selected appointment, and preserve weekly reading');

    const conversationalSafetyQA = await page.evaluate(() => {
      const today = getTodayKey();
      const tomorrow = addDaysToJalaliKey(today, 1);
      const dayAfter = addDaysToJalaliKey(today, 2);
      appData.appointments = [];
      minaConversationBooking = null;
      minaPendingBooking = null;
      const firstTurn = minaBuildReply('برای فردا نوبت رنگ مو برای سارا ثبت کن');
      const secondTurn = minaBuildReply('پانزده و چهل و سه دقیقه');
      const continued = appData.appointments.find(a => a.clientName === 'سارا');
      const multiTurnExactMinute = !!continued && continued.dateKey === tomorrow && continued.time === '15:43';

      appData.appointments = [
        { id:'qa-sara-today', dateKey:today, time:'09:00', clientName:'سارا', service:'کاشت ناخن', status:'pending' },
        { id:'qa-sara-tomorrow', dateKey:tomorrow, time:'10:00', clientName:'سارا', service:'رنگ مو', status:'pending' }
      ];
      const ambiguousDeleteReply = minaBuildReply('نوبت سارا رو پاک کن');
      const ambiguousDeleteSafe = appData.appointments.length === 2 &&
        appData.appointments.every(a => a.status !== 'canceled');

      const exactDateDeleteReply = minaBuildReply('نوبت سارا فردا رو پاک کن');
      const exactDateDeleteSafe = appData.appointments.some(a => a.id === 'qa-sara-today') &&
        !appData.appointments.some(a => a.id === 'qa-sara-tomorrow');

      appData.appointments = [
        { id:'qa-done-delete', dateKey:today, time:'11:00', clientName:'مریم', service:'لیفت مژه', status:'done' },
        { id:'qa-keep-other', dateKey:today, time:'12:00', clientName:'الهام', service:'کاشت ناخن', status:'pending' }
      ];
      const completedDeleteReply = minaBuildReply('نوبت مریم رو حذف کن');
      const completedDeleteSafe = !appData.appointments.some(a => a.id === 'qa-done-delete') &&
        appData.appointments.some(a => a.id === 'qa-keep-other');

      appData.appointments = [
        { id:'qa-unknown-keep', dateKey:today, time:'13:00', clientName:'الهام', service:'کاشت ناخن', status:'pending' }
      ];
      const unknownDeleteReply = minaBuildReply('نوبت ناشناس رو حذف کن');
      const unknownDeleteSafe = appData.appointments.length === 1 &&
        appData.appointments[0].id === 'qa-unknown-keep';

      appData.appointments = [
        { id:'qa-reminder-sara-1', dateKey:today, time:'09:00', clientName:'سارا', service:'کاشت ناخن', status:'pending' },
        { id:'qa-reminder-sara-2', dateKey:tomorrow, time:'10:00', clientName:'سارا', service:'رنگ مو', status:'pending' }
      ];
      const ambiguousReminder = minaFindReferencedAppointment('برای سارا یادآوری نوبت رو ساعت ۱۴ تنظیم کن');
      const reminderAmbiguitySafe = ambiguousReminder === null &&
        appData.appointments.every(a => !a.reminderEnabled);

      appData.appointments = [
        { id:'qa-move-destination', dateKey:tomorrow, time:'15:07', clientName:'سارا', service:'رنگ مو', status:'pending' }
      ];
      const moveDestinationReply = minaBuildReply('نوبت سارا رو بنداز پس فردا');
      const moveDestinationSafe = appData.appointments[0].dateKey === dayAfter;

      return {
        firstTurn, secondTurn, multiTurnExactMinute,
        ambiguousDeleteReply, ambiguousDeleteSafe,
        exactDateDeleteReply, exactDateDeleteSafe,
        completedDeleteReply, completedDeleteSafe,
        unknownDeleteReply, unknownDeleteSafe,
        reminderAmbiguitySafe,
        moveDestinationReply, moveDestinationSafe
      };
    });
    console.log('Mina conversational safety:', JSON.stringify(conversationalSafetyQA));
    assert(conversationalSafetyQA.multiTurnExactMinute,
      'Mina must preserve a booking when the exact spoken time arrives in the next message');
    assert(conversationalSafetyQA.ambiguousDeleteSafe,
      'Mina must never delete one of several same-customer appointments without a date/time');
    assert(conversationalSafetyQA.exactDateDeleteSafe,
      'Mina must select the appointment matching the explicitly named date');
    assert(conversationalSafetyQA.completedDeleteSafe,
      'Mina must be able to delete the explicitly named completed appointment without touching others');
    assert(conversationalSafetyQA.unknownDeleteSafe,
      'An unknown customer name must not fall through and delete another appointment');
    assert(conversationalSafetyQA.reminderAmbiguitySafe,
      'Mina must not attach a reminder to an arbitrary appointment when multiple matches exist');
    assert(conversationalSafetyQA.moveDestinationSafe,
      'A date after a move verb must be treated as the destination date, not the old appointment date');

    const serviceEditByMinaQA = await page.evaluate(() => {
      const dateKey = getTodayKey();
      appData.appointments = [
        { id:'qa-service-edit-by-mina', dateKey, time:'14:13', clientName:'سارا', service:'کاشت ناخن', status:'pending' }
      ];
      const reply = minaBuildReply('خدمت نوبت سارا رو به رنگ مو تغییر بده');
      const appt = appData.appointments[0];
      return {
        reply,
        serviceChanged: appt.service === 'رنگ مو',
        datePreserved: appt.dateKey === dateKey,
        timePreserved: appt.time === '14:13',
        noDuplicate: appData.appointments.length === 1
      };
    });
    assert(serviceEditByMinaQA.serviceChanged && serviceEditByMinaQA.datePreserved &&
      serviceEditByMinaQA.timePreserved && serviceEditByMinaQA.noDuplicate,
      'Mina must edit an appointment service in place without changing its date/time or creating a duplicate');
    console.log('Mina service edit:', JSON.stringify(serviceEditByMinaQA));

    const exactTimeRegression = await page.evaluate(() => {
      minaConversationBooking = null;
      minaPendingBooking = null;
      appData.appointments = [];
      const exactReply = minaBuildReply('برای مشتری دقیقه‌ای فردا ساعت ۱۳:۴۳ نوبت رنگ مو ثبت کن');
      const exactAppt = appData.appointments[0];
      appData.appointments = [];
      const quarterReply = minaBuildReply('برای نازنین فردا یک ربع به ۳ ظهر نوبت کراتین مو ثبت کن');
      const quarterAppt = appData.appointments[0];
      appData.appointments = [{ id:'slot-taken', dateKey:getTodayKey(), time:'14:45', clientName:'مشتری اول', service:'کاشت ناخن', status:'pending' }];
      const conflictReply = minaBuildReply('برای سارا امروز یک ربع به ۳ ظهر نوبت کاشت مژه ثبت کن');
      return {
        exactTime: exactAppt?.time,
        exactOk: exactAppt?.time === '13:43',
        quarterTime: quarterAppt?.time,
        quarterOk: quarterAppt?.time === '14:45',
        conflictBlocked: appData.appointments.length === 1 && conflictReply.includes('قبلاً رزرو شده')
      };
    });
    console.log('Mina exact-time and salon conflict regression:', JSON.stringify(exactTimeRegression));
    assert(exactTimeRegression.exactOk && exactTimeRegression.quarterOk && exactTimeRegression.conflictBlocked,
      'Mina must understand exact minutes, quarter-to times, and reject cross-service time conflicts');

    const messageComposerResult = await page.evaluate(() => {
      document.getElementById('customerMessageType').value = 'discount';
      document.getElementById('customerMessageName').value = 'نازنین';
      document.getElementById('customerMessageDate').value = 'پنجشنبه';
      document.getElementById('customerMessageService').value = 'کراتین مو';
      document.getElementById('customerMessageDiscount').value = '۲۰٪';
      document.getElementById('customerMessageAddress').value = 'شهرک گلستان';
      renderCustomerMessagePreview();
      const message = document.getElementById('customerMessagePreview').value;
      let shared = null;
      window.AndroidApp = { shareText: (title, text) => { shared = { title, text }; } };
      sendCustomerMessage();
      const result = {
        tabExists: !!document.getElementById('tab-messages'),
        personalized: message.includes('نازنین') && message.includes('۲۰٪') && message.includes('شهرک گلستان'),
        noUnfilledTokens: !/\{(?:name|date|time|service|address|discount)\}/.test(message),
        androidShareChooser: shared?.text === message
      };
      delete window.AndroidApp;
      return result;
    });
    assert(messageComposerResult.tabExists && messageComposerResult.personalized &&
      messageComposerResult.noUnfilledTokens && messageComposerResult.androidShareChooser,
      'Customer message templates must personalize optional fields and use Android share chooser');

    const noLegacyFinance = await page.evaluate(() => ({
      noTransactions: !Object.prototype.hasOwnProperty.call(appData, 'transactions'),
      noFinanceTab: !document.querySelector('[id*="finance"]')
    }));
    assert(noLegacyFinance.noTransactions && noLegacyFinance.noFinanceTab,
      'Accounting/finance features must be removed from the app');

    // Static native Android guardrails: validated internet selects Android's normal
    // recognition service; Persian locale and microphone permission remain configured.
    const nativeJava = fs.readFileSync(path.join(__dirname, '../app/src/main/java/app/github/mmp1988/dastyareman/MainActivity.java'), 'utf8');
    assert(nativeJava.includes('SpeechRecognizer.isRecognitionAvailable(this)'), 'Android must check for the default speech recognition service');
    assert(nativeJava.includes('SpeechRecognizer.createSpeechRecognizer(this)'), 'Android online speech service is missing');
    assert(nativeJava.includes('RecognizerIntent.EXTRA_LANGUAGE, "fa-IR"'), 'Android speech locale must remain Persian');
    assert(nativeJava.includes('RecognizerIntent.EXTRA_PARTIAL_RESULTS, true'), 'Android speech should enable partial results');
    assert(nativeJava.includes('startSpeechRecognition(targetInputId, buttonId, false)'), 'Android must start the default recognizer without a strict network validation gate');
    assert(nativeJava.includes('Manifest.permission.RECORD_AUDIO'), 'Android microphone permission handling is missing');
    assert(nativeJava.includes('target.getName() + ".previous"') &&
      nativeJava.includes('Cannot restore previous'), 'Android bundled page replacement must retain rollback safety');
    assert(nativeJava.includes('bytes.size() < 50_000') &&
      nativeJava.includes('lowerHtml.contains("</html>")') &&
      nativeJava.includes('lowerHtml.contains("</script>")'),
      'Android content updater must reject truncated or invalid HTML before replacing the offline page');
    assert(nativeJava.includes('final boolean contentUnchanged = unchanged') &&
      nativeJava.includes('prefs.edit().putLong("last_success_ms", System.currentTimeMillis()).apply()'),
      'Android updater must save its success timestamp only after the new content is safely installed');
    assert(nativeJava.includes('Intent.ACTION_SENDTO, smsUri'), 'Android must open the installed SMS app for prepared customer messages');
    assert(nativeJava.includes('Intent.ACTION_DIAL, uri'), 'Android must route phone links to the dialer');
    assert(nativeJava.includes('Intent.createChooser(sendIntent, "ارسال با...")'), 'Android must offer installed apps through the share chooser');

    // CRUD: create, edit and delete an appointment through the app's own form handlers.
    const appointmentResult = await page.evaluate(() => {
      const set = (id, value) => { document.getElementById(id).value = value; };
      selectedDateKey = getTodayKey();
      document.getElementById('apptDate').value = toPersianDigits(selectedDateKey.replace(/-/g, '/'));
      set('editApptId', '');
      set('apptClientName', 'مشتری تست');
      set('apptPhone', '09121112233');
      set('apptTime', '11:30');
      set('apptService', 'کلاسیک');
      set('apptDate', toPersianDigits(selectedDateKey.replace(/-/g, '/')));
      set('apptNotes', 'یادداشت تست نوبت');
      set('apptAlarm', '15');
      set('apptStatus', 'pending');
      set('apptNextFollowupDate', '');
      set('apptNextFollowupTime', '10:00');
      saveAppointment();
      const created = appData.appointments.find(a => a.clientName === 'مشتری تست');
      if (!created) return { created:false };
      set('editApptId', created.id);
      set('apptClientName', 'مشتری تست ویرایش‌شده');
      set('apptTime', '12:00');
      saveAppointment();
      const edited = appData.appointments.find(a => a.id === created.id);
      const editOk = edited?.clientName === 'مشتری تست ویرایش‌شده' && edited?.time === '12:00';
      window.confirm = () => true;
      deleteAppointment(created.id);
      return { created:true, editOk, notesSaved:edited?.notes === 'یادداشت تست نوبت', deleted:!appData.appointments.some(a => a.id === created.id) };
    });

    assert(appointmentResult.created && appointmentResult.editOk && appointmentResult.notesSaved && appointmentResult.deleted, 'Appointment create/edit/delete/notes failed');

    // All-appointments search/filter now lives inside Home; no duplicate appointments page remains.
    const completedArchiveQA = await page.evaluate(() => {
      const panel = document.getElementById('allAppointmentsPanel');
      const home = document.getElementById('tab-calendar');
      const hasHub = !!panel && !!document.getElementById('appointmentHubList') &&
        !document.getElementById('tab-appointments') && !!home && home.contains(panel);
      switchTab('appointments', null);
      const legacyRouteMapsHome = home?.classList.contains('active') === true;
      if (panel) panel.open = true;
      if (typeof renderAppointmentsHub === 'function') renderAppointmentsHub();
      const hubRendered = !!document.querySelector('#appointmentHubStats .appointment-hub-stat');
      const originalAppointments = appData.appointments.slice();
      const qaPrimary = { id:'qa-hub-primary', dateKey:getTodayKey(), time:'10:21', clientName:'مشتری فهرست اصلی', service:'کوتاهی مو', status:'done' };
      const qaFollowup = { id:'qa-hub-followup', dateKey:getTodayKey(), time:'11:43', clientName:'مشتری فهرست ترمیم', service:'ترمیم مو', status:'canceled', appointmentType:'followup', parentAppointmentId:'qa-hub-primary' };
      appData.appointments.push(qaPrimary,qaFollowup);
      document.getElementById('appointmentHubFilter').value='all';
      setAppointmentHubType('primary');
      const primaryListOnly = document.querySelectorAll('#appointmentHubList [data-appointment-id="qa-hub-primary"]').length===1 &&
        document.querySelectorAll('#appointmentHubList [data-appointment-id="qa-hub-followup"]').length===0;
      const primaryDoneEditable = !!document.querySelector('#appointmentHubList [data-appointment-id="qa-hub-primary"] button[onclick*="openApptModal"]');
      setAppointmentHubType('followup');
      const followupListOnly = document.querySelectorAll('#appointmentHubList [data-appointment-id="qa-hub-followup"]').length===1 &&
        document.querySelectorAll('#appointmentHubList [data-appointment-id="qa-hub-primary"]').length===0;
      const canceledFollowupEditable = !!document.querySelector('#appointmentHubList [data-appointment-id="qa-hub-followup"] button[onclick*="openApptModal"]');
      const followupDeletable = !!document.querySelector('#appointmentHubList [data-appointment-id="qa-hub-followup"] button[onclick*="deleteAppointment"]');
      appData.appointments = originalAppointments;
      setAppointmentHubType('primary');
      document.getElementById('appointmentHubFilter').value='upcoming';
      const item = { id:'qa-completed-archive', dateKey:getTodayKey(), time:'15:27', clientName:'مشتری تاریخچه', phone:'09127778899', service:'لیفت مژه', notes:'سابقه ثابت', status:'done', completedAt:Date.now() };
      appData.appointments.push(item);
      const key = findClientProfileKeyForAppointment(item) || clientKeyFromFields(item.phone,item.clientName);
      getClientProfile(key);
      window.confirm = () => true;
      deleteAppointment(item.id);
      const archived = (appData.clientProfiles[key]?.records || []).find(r => r.id === 'done_'+item.id);
      const appointmentRemoved = !appData.appointments.some(a => a.id === item.id);
      const archivedImmutable = archived?.immutable === true && archived?.service === 'لیفت مژه' && archived?.notes === 'سابقه ثابت';
      if (archived) deleteClientHistoryItem(encodeURIComponent(key), encodeURIComponent(archived.id), 'record');
      const explicitHistoryDelete = !(appData.clientProfiles[key]?.records || []).some(r => r.id === 'done_'+item.id);
      return { hasHub, hubRendered, primaryListOnly, followupListOnly, primaryDoneEditable, canceledFollowupEditable, followupDeletable, legacyRouteMapsHome, appointmentRemoved, archivedImmutable, explicitHistoryDelete };
    });
    assert(completedArchiveQA.hasHub && completedArchiveQA.hubRendered && completedArchiveQA.legacyRouteMapsHome, 'All-appointments hub must render inside Home and old appointments routes must redirect to Home');
    assert(completedArchiveQA.primaryListOnly && completedArchiveQA.followupListOnly, 'Primary and follow-up tabs must show only their own appointment type');
    assert(completedArchiveQA.primaryDoneEditable && completedArchiveQA.canceledFollowupEditable && completedArchiveQA.followupDeletable, 'All appointment statuses must remain editable and deletable from their matching list');
    assert(completedArchiveQA.appointmentRemoved && completedArchiveQA.archivedImmutable, 'Deleting a completed appointment must archive an immutable history record');
    assert(completedArchiveQA.explicitHistoryDelete, 'History records must be deletable only through the explicit history action');
    console.log('Completed appointment archive:', JSON.stringify(completedArchiveQA));

    // Permanent customer archive integrity: every removal path must snapshot first,
    // and explicit archive deletion must not be undone by saveData's automatic sync.
    const historyIntegrityQA = await page.evaluate(async () => {
      const originalData = JSON.parse(JSON.stringify(appData));
      const originalConfirm = window.confirm;
      window.confirm = () => true;
      try {
        appData.appointments = [];
        appData.clientProfiles = {};
        appData.clientNotes = {};
        appData.customerHistory = [];
        appData.customerHistoryDeletedIds = [];

        const pending = { id:'qa-history-delete-pending', dateKey:getTodayKey(), time:'09:17', clientName:'مشتری حذف نوبت', phone:'09121110001', service:'کاشت مژه', status:'pending' };
        appData.appointments.push(pending);
        saveData();
        deleteAppointment(pending.id);
        const deletedAppointmentArchived = appData.customerHistory.some(x => x.id==='appointment_'+pending.id && x.clientName===pending.clientName && x.deletedFromSchedule===true);

        const active = { id:'qa-history-manual-delete', dateKey:getTodayKey(), time:'10:18', clientName:'مشتری حذف سابقه', phone:'09121110002', service:'لیفت مژه', status:'pending' };
        appData.appointments.push(active);
        saveData();
        deleteCustomerHistoryItem(encodeURIComponent('appointment_'+active.id));
        saveData();
        const manualDeleteNotResurrected = !appData.customerHistory.some(x => x.id==='appointment_'+active.id);

        const keepActive = { id:'qa-history-clear-all', dateKey:getTodayKey(), time:'11:19', clientName:'مشتری پاکسازی آرشیو', phone:'09121110003', service:'ترمیم', status:'pending' };
        appData.appointments.push(keepActive);
        saveData();
        const clearAllButtonPresent = !!document.querySelector('[onclick="clearCustomerHistoryArchive()"]');
        clearCustomerHistoryArchive();
        saveData();
        const clearAllKeepsAppointments = appData.appointments.some(x => x.id===keepActive.id);
        const clearAllStaysEmpty = appData.customerHistory.length===0;

        const clearCalendarItem = { id:'qa-history-clear-calendar', dateKey:getTodayKey(), time:'12:20', clientName:'مشتری پاکسازی تقویم', phone:'09121110004', service:'اکستنشن', status:'pending' };
        appData.appointments.push(clearCalendarItem);
        saveData();
        clearAllUserEntries();
        const clearCalendarPreservesArchive = appData.customerHistory.some(x => x.id==='appointment_'+clearCalendarItem.id && x.deletedFromSchedule===true);

        const clientKey = clientKeyFromFields('09121110005','مشتری حذف پرونده');
        getClientProfile(clientKey).name = 'مشتری حذف پرونده';
        const clientAppointment = { id:'qa-history-delete-client', dateKey:getTodayKey(), time:'13:21', clientName:'مشتری حذف پرونده', phone:'09121110005', service:'والیوم', status:'pending' };
        appData.appointments.push(clientAppointment);
        saveData();
        await deleteClient(clientKey);
        const deletingClientPreservesArchive = appData.customerHistory.some(x => x.id==='appointment_'+clientAppointment.id && x.clientName==='مشتری حذف پرونده');

        const fullKey='09121110006';
        const fullProfile=getClientProfile(fullKey);
        fullProfile.name='مشتری تاریخچه کامل';
        fullProfile.phone=fullKey;
        fullProfile.notes='یادداشت کامل پرونده';
        fullProfile.birthDate='1375-04-12';
        fullProfile.aliases=['اسم مستعار آزمایشی'];
        fullProfile.customFields=[{id:'cf1',label:'حساسیت',value:'چسب خاص'}];
        fullProfile.photoRef='qa-profile-photo-ref';
        fullProfile.records=[{id:'qa-work-full',dateKey:getTodayKey(),time:'14:35',service:'اکستنشن مژه',notes:'توضیح کار کامل',customValues:{w1:{label:'مدل',value:'گربه‌ای'}},photoRef:'qa-work-photo',beforePhotoRef:'qa-before-photo',afterPhotoRef:'qa-after-photo',createdAt:Date.now()}];
        appData.reminders.push({id:'qa-reminder-full',clientId:fullProfile.clientId,clientKey:fullKey,message:'یادآوری آزمایشی'});
        const fullAppointment={id:'qa-appt-full',dateKey:getTodayKey(),time:'15:45',clientName:fullProfile.name,phone:fullKey,clientId:fullProfile.clientId,service:'ترمیم والیوم',notes:'یادداشت نوبت',alarm:'30',status:'pending',appointmentType:'followup',parentAppointmentId:'qa-parent'};
        appData.appointments.push(fullAppointment);
        saveData();
        const profileArchive=appData.customerHistory.find(x=>x.recordType==='profile'&&x.clientId===fullProfile.clientId);
        const workArchive=appData.customerHistory.find(x=>x.id==='work_qa-work-full');
        const fullAppointmentArchive=appData.customerHistory.find(x=>x.id==='appointment_qa-appt-full');
        const fullProfileDetailsArchived=!!(profileArchive?.profileSnapshot?.notes==='یادداشت کامل پرونده'&&profileArchive?.profileSnapshot?.birthDate==='1375-04-12'&&profileArchive?.profileSnapshot?.customFields?.[0]?.value==='چسب خاص'&&profileArchive?.relatedReminders?.some(x=>x.message==='یادآوری آزمایشی'));
        const workDetailsArchived=!!(workArchive?.workSnapshot?.customValues?.w1?.value==='گربه‌ای'&&workArchive?.workSnapshot?.beforePhotoRef==='qa-before-photo'&&workArchive?.workSnapshot?.afterPhotoRef==='qa-after-photo');
        const appointmentDetailsArchived=!!(fullAppointmentArchive?.appointmentSnapshot?.alarm==='30'&&fullAppointmentArchive?.appointmentSnapshot?.parentAppointmentId==='qa-parent');
        await deleteClient(fullKey);
        const fullSnapshotSurvivesProfileDelete=appData.customerHistory.some(x=>x.id===profileArchive?.id&&x.profileSnapshot?.notes==='یادداشت کامل پرونده');

        return { deletedAppointmentArchived, manualDeleteNotResurrected, clearAllButtonPresent, clearAllKeepsAppointments, clearAllStaysEmpty, clearCalendarPreservesArchive, deletingClientPreservesArchive, fullProfileDetailsArchived, workDetailsArchived, appointmentDetailsArchived, fullSnapshotSurvivesProfileDelete };
      } finally {
        appData = originalData;
        saveData();
        window.confirm = originalConfirm;
        renderCalendar();
        renderClientsTab();
      }
    });
    assert(historyIntegrityQA.deletedAppointmentArchived, 'Deleting a pending appointment must leave a permanent archive record');
    assert(historyIntegrityQA.manualDeleteNotResurrected, 'A user-deleted archive record must not reappear on the next save');
    assert(historyIntegrityQA.clearAllButtonPresent && historyIntegrityQA.clearAllKeepsAppointments && historyIntegrityQA.clearAllStaysEmpty, 'Clear-all archive must be explicit and must not delete live appointments');
    assert(historyIntegrityQA.clearCalendarPreservesArchive, 'Clearing all calendar entries must preserve their archive records');
    assert(historyIntegrityQA.deletingClientPreservesArchive, 'Deleting a customer profile must preserve appointment archive records');
    assert(historyIntegrityQA.fullProfileDetailsArchived, 'Full profile notes, birthday, custom fields and linked reminders must be archived');
    assert(historyIntegrityQA.workDetailsArchived, 'Work records must preserve custom fields and before/after photo references');
    assert(historyIntegrityQA.appointmentDetailsArchived, 'Appointments must preserve all additional fields in their archive snapshot');
    assert(historyIntegrityQA.fullSnapshotSurvivesProfileDelete, 'Full customer profile snapshots must survive customer deletion');
    console.log('Permanent customer history integrity:', JSON.stringify(historyIntegrityQA));


    // Salon-wide exclusivity: two different customers/services cannot share one date and time.
    const duplicateResult = await page.evaluate(() => {
      const set = (id, value) => { document.getElementById(id).value = value; };
      appData.appointments = [];
      selectedDateKey = getTodayKey();
      document.getElementById('apptDate').value = toPersianDigits(selectedDateKey.replace(/-/g, '/'));
      const fill = (name, phone, service) => {
        set('editApptId', '');
        set('apptClientName', name);
        set('apptPhone', phone);
        set('apptTime', '14:00');
        set('apptService', service);
        set('apptNotes', '');
        set('apptAlarm', '15');
        set('apptStatus', 'pending');
        set('apptNextFollowupDate', ''); set('apptNextFollowupTime', '10:00');
      };
      fill('مشتری اول', '09123334455', 'والیوم'); saveAppointment();
      fill('مشتری دوم', '09125556677', 'کراتین مو'); saveAppointment();
      return appData.appointments.filter(a => a.dateKey === selectedDateKey && a.time === '14:00' && a.status !== 'canceled').length;
    });
    assert.strictEqual(duplicateResult, 1, 'Salon-wide same-time appointment conflict was not blocked');

    // Client CRUD: create profile, rename/update phone, then delete it.
    const clientResult = await page.evaluate(async () => {
      document.getElementById('newClientName').value = 'مشتری پرونده تست';
      document.getElementById('newClientPhone').value = '09128887766';
      createClientProfile();
      const oldKey = '09128887766';
      const exists = !!appData.clientProfiles[oldKey];
      document.getElementById('newClientName').value = 'نام تکراری';
      document.getElementById('newClientPhone').value = '09128887766';
      createClientProfile();
      const duplicateBlocked = Object.keys(appData.clientProfiles).filter(k => k === oldKey).length === 1 &&
        appData.clientProfiles[oldKey]?.name === 'مشتری پرونده تست';
      document.getElementById('editClientOriginalKey').value = oldKey;
      document.getElementById('editClientName').value = 'مشتری پرونده ویرایش';
      document.getElementById('editClientPhone').value = '09128887767';
      saveEditedClient();
      const newKey = '09128887767';
      const edited = !!appData.clientProfiles[newKey] && appData.clientProfiles[newKey].name === 'مشتری پرونده ویرایش';
      window.confirm = () => true;
      await deleteClient(newKey);
      return { exists, duplicateBlocked, edited, deleted:!appData.clientProfiles[newKey] };
    });
    assert(clientResult.exists && clientResult.duplicateBlocked && clientResult.edited && clientResult.deleted, 'Client create/edit/delete or duplicate prevention failed');

    // Mina natural-language customer operations: rename, change phone, preserve the same appointment identity, and delete.
    const minaCustomerLanguageQA = await page.evaluate(() => {
      appData.clientProfiles = {};
      appData.clientNotes = {};
      appData.appointments = [];
      const originalKey = '09120000001';
      const profile = getClientProfile(originalKey);
      profile.name = 'مینا';
      profile.phone = originalKey;
      profile.clientId = 'qa-mina-stable-client';
      appData.appointments.push({
        id:'qa-mina-stable-appointment', clientId:profile.clientId, clientName:'مینا',
        phone:originalKey, dateKey:getTodayKey(), time:'14:00', service:'لیفت مژه', status:'pending'
      });
      const renameReply = minaTryManageClientFromMessage('اسم مینا رو بکن مینا جون');
      const renamed = profile.name === 'مینا جون' &&
        appData.appointments[0].clientName === 'مینا جون' &&
        profile.aliases.includes('مینا');
      const phoneReply = minaTryManageClientFromMessage('شماره تلفن مینا جون رو تغییر بده به 09120000002');
      const newKey = '09120000002';
      const phoneChanged = !!appData.clientProfiles[newKey] &&
        !appData.clientProfiles[originalKey] &&
        appData.clientProfiles[newKey].phone === newKey &&
        appData.appointments[0].phone === newKey &&
        appData.appointments[0].clientId === 'qa-mina-stable-client';
      window.confirm = () => true;
      const deleteReply = minaTryManageClientFromMessage('پرونده مینا جون رو حذف کن');
      const deleted = !appData.clientProfiles[newKey] &&
        !appData.appointments.some(a => a.id === 'qa-mina-stable-appointment');
      const before = Object.keys(appData.clientProfiles).length;
      const appointmentWasNotTreatedAsProfile = minaTryAddClientFromMessage('برای مینا نوبت فردا ساعت ۱۴ ثبت کن') === null &&
        Object.keys(appData.clientProfiles).length === before;
      return { renamed, phoneChanged, deleted, appointmentWasNotTreatedAsProfile,
        replies:[renameReply,phoneReply,deleteReply] };
    });
    assert(minaCustomerLanguageQA.renamed, 'Natural-language customer rename did not preserve the appointment link and offline alias');
    assert(minaCustomerLanguageQA.phoneChanged, 'Changing a customer phone number did not migrate the profile key and appointment identity');
    assert(minaCustomerLanguageQA.deleted, 'Natural-language customer deletion did not remove the matching profile and appointment');
    assert(minaCustomerLanguageQA.appointmentWasNotTreatedAsProfile, 'An appointment request was incorrectly parsed as customer creation');

    // Natural-language profile creation and a separate phone-number follow-up must join the same record offline.
    const minaCreateAndPhoneQA = await page.evaluate(() => {
      appData.clientProfiles = {};
      appData.clientNotes = {};
      const createReply = minaTryAddClientFromMessage('برای مشتری جدید به اسم مامان مینا پرونده بساز');
      const created = Object.entries(appData.clientProfiles).find(([key,p]) => p.name === 'مامان مینا');
      const phoneReply = minaTryAddClientFromMessage('این شماره تلفن مامان مینا هست 09123456789');
      const finalProfile = appData.clientProfiles['09123456789'];
      return {
        created:!!created,
        phoneAttached:!!finalProfile && finalProfile.name === 'مامان مینا' && finalProfile.phone === '09123456789',
        noDuplicate:Object.values(appData.clientProfiles).filter(p => p.name === 'مامان مینا').length === 1,
        replies:[createReply,phoneReply]
      };
    });
    assert(minaCreateAndPhoneQA.created, 'Mina did not create a customer profile from a natural Persian sentence');
    assert(minaCreateAndPhoneQA.phoneAttached, 'A separate phone-number message did not attach to the correct customer profile');
    assert(minaCreateAndPhoneQA.noDuplicate, 'Adding a phone number created a duplicate customer profile');
    
    // Preserve the exact customer name from the original request, keep the directory
    // visible after creation, and interpret an explicit all-customer deletion as deletion.
    const minaExactCustomerAndBulkDeleteQA = await page.evaluate(() => {
      appData.clientProfiles = {};
      appData.clientNotes = {};
      appData.appointments = [];
      const modal = document.getElementById('clientProfileModal');
      if (modal) modal.classList.remove('open');
      const createReply = minaTryAddClientFromMessage('مینا برای مامان مینا تو قسمت مشتریان یه دونه پرونده باز کن');
      const created = Object.values(appData.clientProfiles).find(p => p.name === 'مامان مینا');
      const profileModalStayedClosed = !modal || !modal.classList.contains('open');

      const keyA = clientKeyFromFields('09120000031', 'مامان مینا');
      const keyB = clientKeyFromFields('', 'مشتری آزمایشی دوم');
      appData.clientProfiles[keyA] = { name:'مامان مینا', phone:'09120000031', clientId:'qa-bulk-client-a' };
      appData.clientProfiles[keyB] = { name:'مشتری آزمایشی دوم', phone:'', clientId:'qa-bulk-client-b' };
      appData.clientNotes[keyA] = 'یادداشت آزمایشی';
      appData.appointments = [
        { id:'qa-bulk-appt-a', clientId:'qa-bulk-client-a', clientName:'مامان مینا', phone:'09120000031', dateKey:getTodayKey(), time:'12:00' },
        { id:'qa-bulk-appt-b', clientId:'qa-bulk-client-b', clientName:'مشتری آزمایشی دوم', dateKey:getTodayKey(), time:'13:00' }
      ];
      window.confirm = () => true;
      const bulkReply = minaTryManageClientFromMessage('هرچی پرونده تو قسمت مشتریان هستو حذف کن');
      return {
        exactName:!!created && created.name === 'مامان مینا',
        profileModalStayedClosed,
        allProfilesDeleted:Object.keys(appData.clientProfiles).length === 0,
        customerNotesDeleted:Object.keys(appData.clientNotes).length === 0,
        linkedAppointmentsDeleted:!appData.appointments.some(a => /^qa-bulk-appt-/.test(a.id)),
        noPhantomProfile:Object.values(appData.clientProfiles).every(p => p.name !== 'های موجود'),
        replies:[createReply,bulkReply]
      };
    });
    assert(minaExactCustomerAndBulkDeleteQA.exactName,
      'Mina did not preserve the exact «مامان مینا» name from the natural Persian create request');
    assert(minaExactCustomerAndBulkDeleteQA.profileModalStayedClosed,
      'Mina automatically opened the long customer profile after creating a record');
    assert(minaExactCustomerAndBulkDeleteQA.allProfilesDeleted &&
      minaExactCustomerAndBulkDeleteQA.customerNotesDeleted &&
      minaExactCustomerAndBulkDeleteQA.linkedAppointmentsDeleted &&
      minaExactCustomerAndBulkDeleteQA.noPhantomProfile,
      'Bulk customer deletion did not safely remove all linked profiles, notes and appointments');




    // A customer without a phone number must still have a stable profile identity,
    // show the next appointment in the directory, and appear in the main calendar.
    const noPhoneAppointmentQA = await page.evaluate(() => {
      appData.clientProfiles = {};
      appData.appointments = [];
      selectedDateKey = getTodayKey();
      document.getElementById('apptDate').value = toPersianDigits(selectedDateKey.replace(/-/g, '/'));
      const set = (id, value) => { document.getElementById(id).value = value; };
      set('editApptId', '');
      set('apptClientName', 'مشتری بدون شماره');
      set('apptPhone', '');
      set('apptTime', '10:07');
      set('apptService', 'کاشت ناخن');
      set('apptNotes', '');
      set('apptAlarm', '15');
      set('apptStatus', 'pending');
      set('apptNextFollowupDate', ''); set('apptNextFollowupTime', '10:00');
      saveAppointment();
      const appt = appData.appointments.find(a => a.clientName === 'مشتری بدون شماره');
      const key = clientKeyFromFields('', 'مشتری بدون شماره');
      const profile = appData.clientProfiles[key];
      renderClientsTab();
      const card = [...document.querySelectorAll('#clientsListContainer > div')].find(el => el.textContent.includes('مشتری بدون شماره'));
      renderCalendar();
      renderDaySchedule();
      return {
        appointmentCreated: !!appt,
        phoneIsEmpty: !!appt && !appt.phone,
        linkedByClientId: !!appt && !!profile && appt.clientId === profile.clientId,
        customerListed: !!card,
        dateShown: !!card && card.textContent.includes(formatJalaliFull(appt.dateKey)),
        timeShown: !!card && card.textContent.includes(toPersianDigits('10:07')),
        calendarDayCount: appData.appointments.filter(a => a.dateKey === selectedDateKey && a.status !== 'canceled').length
      };
    });
    assert(noPhoneAppointmentQA.appointmentCreated && noPhoneAppointmentQA.phoneIsEmpty &&
      noPhoneAppointmentQA.linkedByClientId && noPhoneAppointmentQA.customerListed &&
      noPhoneAppointmentQA.dateShown && noPhoneAppointmentQA.timeShown &&
      noPhoneAppointmentQA.calendarDayCount === 1,
      'No-phone customer appointments must remain linked and visible in customer list and main calendar');

    // Primary appointment + linked follow-up must be two durable records,
    // both visible in the client profile and the main calendar.
    const primaryFollowupQA = await page.evaluate(() => {
      appData.appointments = [];
      appData.clientProfiles = {};
      const clientName = 'مشتری نوبت اصلی و ترمیم';
      selectedDateKey = getTodayKey();
      document.getElementById('apptDate').value = toPersianDigits(selectedDateKey.replace(/-/g, '/'));
      const set = (id, value) => { document.getElementById(id).value = value; };
      set('editApptId', '');
      set('apptClientName', clientName);
      set('apptPhone', '');
      set('apptTime', '10:17');
      set('apptService', 'کاشت مژه');
      set('apptNotes', 'نوبت اصلی تست');
      set('apptAlarm', '15');
      set('apptStatus', 'pending');
      set('apptBirthdayYear', '1375');
      set('apptBirthdayMonth', '08');
      set('apptBirthdayDay', '12');
      const expectedNextDate=addDaysToJalaliKey(selectedDateKey,14);
      toggleNextFollowupPicker();
      const nextCalendarOpened=document.getElementById('nextFollowupJalaliPicker').style.display!=='none';
      selectNextFollowupDate(expectedNextDate);
      set('apptNextFollowupTime', '09:42');
      saveAppointment();
      const primary = appData.appointments.find(a => a.clientName === clientName && !isFollowupAppointment(a));
      const followup = appData.appointments.find(a => a.parentAppointmentId === primary?.id);
      const key = primary ? findClientProfileKeyForAppointment(primary) : '';
      renderClientsTab();
      const card = [...document.querySelectorAll('#clientsListContainer > div')].find(el => el.textContent.includes(clientName));
      const cardText = card?.textContent || '';
      if (key) openClientRecord(key);
      if (primary) editClientAppointmentInline(primary.id);
      const inlineEditWorks = !!primary &&
        clientEditingNextAppointmentId === primary.id &&
        document.getElementById('clientNextTime').value === primary.time &&
        document.getElementById('clientNextService').value === primary.service &&
        document.getElementById('clientNextAppointmentType').value === 'primary' &&
        document.getElementById('clientProfileModal').classList.contains('open');
      if (key) openClientRecord(key);
      const compactAppointmentUI = !!document.querySelector('#clientScheduledAppointments .client-appointment-row') ||
        document.querySelector('#clientScheduledAppointments').style.display === 'flex';
      const nextFormStartsNew = clientEditingNextAppointmentId === null &&
        !document.getElementById('clientNextDate').value &&
        document.getElementById('clientNextTime').value === '10:00';
      const extraDate = addDaysToJalaliKey(selectedDateKey, 21);
      document.getElementById('clientNextDate').value = toPersianDigits(extraDate.replace(/-/g, '/'));
      document.getElementById('clientNextTime').value = '11:33';
      document.getElementById('clientNextService').value = 'مراجعه جداگانه سوم';
      saveClientNextAppointment();
      const extraAppointment = appData.appointments.find(a => a.clientName === clientName && a.service === 'مراجعه جداگانه سوم');
      if (key) openClientRecord(key);
      const profileText = document.getElementById('clientScheduledAppointments')?.textContent || '';
      const primaryDate = primary?.dateKey || '';
      const followupDate = followup?.dateKey || '';
      viewYear = Number(followupDate.slice(0,4));
      viewMonth = Number(followupDate.slice(5,7));
      selectedDateKey = followupDate;
      showFollowupOnly = false;
      renderCalendar();
      renderDaySchedule();
      const calendarText = document.getElementById('calendarGrid').textContent || '';
      const scheduleText = document.getElementById('dayAppointmentsBody').textContent || '';
      const calendarShowsFollowup = calendarText.includes('نوبت بعدی');
      const calendarShowsPrimary = calendarText.includes('نوبت اصلی');
      const scheduleShowsFollowup = scheduleText.includes('نوبت بعدی');
      const scheduleShowsPrimary = scheduleText.includes('نوبت اصلی');
      if (primary) cycleStatus(primary.id);
      const cardAfterDone = [...document.querySelectorAll('#clientsListContainer > div')].find(el => el.textContent.includes(clientName));
      const followupStillShownAfterDone = !!cardAfterDone && cardAfterDone.textContent.includes('نوبت بعدی');
      return {
        primaryCreated:!!primary,
        followupCreated:!!followup,
        birthdaySavedFromAppointment:!!key && appData.clientProfiles[key]?.birthDate === '1375-08-12',
        birthdayAppearsInBirthdayList:!!key && (() => { renderClientBirthdays(); return [...document.querySelectorAll('#clientBirthdaysList [data-client-birthday-key]')].some(row => row.dataset.clientBirthdayKey === encodeURIComponent(key)); })(),
        linkedToPrimary:!!followup && followup.parentAppointmentId === primary.id,
        followupHasOwnDateAndTime:!!followup && followup.dateKey === expectedNextDate && followup.time === '09:42',
        nextAppointmentCalendarOpens:nextCalendarOpened,
        cardShowsBoth:cardText.includes('نوبت اصلی') && cardText.includes('نوبت بعدی'),
        profileShowsBoth:profileText.includes('نوبت اصلی') && profileText.includes('نوبت بعدی'),
        profileHasEditDelete:!!document.querySelector('#clientScheduledAppointments [data-client-appt-edit]') && !!document.querySelector('#clientScheduledAppointments [data-client-appt-delete]'),
        inlineEditWorks,
        compactAppointmentUI,
        profileFormAddsNewWithoutOverwriting:nextFormStartsNew && !!extraAppointment &&
          appData.appointments.some(a => a.id === primary.id) &&
          appData.appointments.some(a => a.id === followup.id) &&
          extraAppointment.dateKey === extraDate && extraAppointment.time === '11:33',
        calendarShowsFollowup,
        calendarShowsPrimary,
        scheduleShowsFollowup,
        scheduleShowsPrimary,
        followupStillShownAfterDone,
        primaryDate,
        followupDate
      };
    });
    assert(primaryFollowupQA.primaryCreated && primaryFollowupQA.followupCreated &&
      primaryFollowupQA.linkedToPrimary && primaryFollowupQA.followupHasOwnDateAndTime &&
      primaryFollowupQA.nextAppointmentCalendarOpens,
      'Primary and next appointment must use a separate Jalali calendar and independently selected exact time, then be stored with a stable parent link');
    assert(primaryFollowupQA.birthdaySavedFromAppointment && primaryFollowupQA.birthdayAppearsInBirthdayList,
      'Birthday entered in the appointment form must be saved to the customer profile and birthday list');
    assert(primaryFollowupQA.cardShowsBoth && primaryFollowupQA.profileShowsBoth && primaryFollowupQA.profileHasEditDelete,
      'Customer card and profile must show both appointment types with edit/delete actions');
    assert(primaryFollowupQA.inlineEditWorks && primaryFollowupQA.compactAppointmentUI,
      'Customer appointment controls must be compact and edit directly inside the customer profile');
    assert(primaryFollowupQA.profileFormAddsNewWithoutOverwriting,
      'Adding another appointment from the customer profile must create a new record without overwriting the primary or follow-up');
    assert(primaryFollowupQA.calendarShowsFollowup && primaryFollowupQA.calendarShowsPrimary && primaryFollowupQA.scheduleShowsFollowup && primaryFollowupQA.scheduleShowsPrimary,
      'Main calendar and day schedule must visibly distinguish follow-up appointments');
    assert(primaryFollowupQA.followupStillShownAfterDone,
      'Marking the primary appointment done must not hide or remove its future follow-up');
    console.log('Primary/follow-up integration:', JSON.stringify(primaryFollowupQA));

    // Direct follow-up booking from the appointment modal must open the Jalali
    // calendar, accept a manually chosen date and minute-precise time, and skip
    // the automatic 14/21/28-day scheduling controls.
    const directFollowupModalQA = await page.evaluate(() => {
      const name = 'مشتری ترمیم با تاریخ دلخواه';
      const clientId = 'qa-direct-followup-client';
      const today = getTodayKey();
      const targetDate = addDaysToJalaliKey(today, 17);
      appData.clientProfiles = {
        [name]: { name, phone:'', clientId, records:[] }
      };
      appData.appointments = [{
        id:'qa-direct-followup-primary', appointmentType:'primary', parentAppointmentId:'',
        dateKey:today, time:'09:00', clientName:name, phone:'', clientId,
        service:'کاشت مژه', status:'done', alarm:'none'
      }];
      selectedDateKey = today;
      viewYear = Number(today.slice(0,4));
      viewMonth = Number(today.slice(5,7));
      openApptModal();
      document.getElementById('apptClientName').value = name;
      document.getElementById('apptPhone').value = '';
      document.getElementById('apptService').value = 'ترمیم مژه';
      document.getElementById('apptTime').value = '13:47';
      document.getElementById('apptType').value = 'followup';
      updateAppointmentTypeUI();
      const calendarOpened = document.getElementById('apptJalaliPicker').style.display === 'block';
      const todayShortcutsPresent = !!document.querySelector('#apptJalaliPicker button[onclick="selectAppointmentJalaliToday()"]') && !!document.querySelector('#nextFollowupJalaliPicker button[onclick="selectNextFollowupToday()"]');
      const autoScheduleHidden = document.getElementById('autoFollowupSection').style.display === 'none';
      selectAppointmentJalaliDate(targetDate);
      saveAppointment();
      const created = appData.appointments.find(a => a.appointmentType === 'followup' &&
        a.parentAppointmentId === 'qa-direct-followup-primary' && a.clientName === name);
      const linkedFollowups = appData.appointments.filter(a => a.parentAppointmentId === 'qa-direct-followup-primary');
      return {
        calendarOpened,
        todayShortcutsPresent,
        autoScheduleHidden,
        saved:!!created,
        exactDate:!!created && created.dateKey === targetDate,
        exactTime:!!created && created.time === '13:47',
        linkedToPrimary:!!created && created.parentAppointmentId === 'qa-direct-followup-primary',
        noDuplicateFollowup:linkedFollowups.length === 1,
        pickerClosedAfterSelection:document.getElementById('apptJalaliPicker').style.display === 'none'
      };
    });
    assert(directFollowupModalQA.calendarOpened && directFollowupModalQA.todayShortcutsPresent && directFollowupModalQA.autoScheduleHidden &&
      directFollowupModalQA.saved && directFollowupModalQA.exactDate && directFollowupModalQA.exactTime &&
      directFollowupModalQA.linkedToPrimary && directFollowupModalQA.noDuplicateFollowup &&
      directFollowupModalQA.pickerClosedAfterSelection,
      'Direct follow-up booking must use a manually selected Jalali date/time and must not show auto-schedule controls');
    console.log('Direct follow-up modal:', JSON.stringify(directFollowupModalQA));

    const homeDashboardQA = await page.evaluate(() => {
      const today = getTodayKey();
      const tomorrow = addDaysToJalaliKey(today, 1);
      appData.appointments = [
        { id:'qa-home-late', dateKey:today, time:'14:45', clientName:'مشتری دوم', service:'لیفت', status:'pending', alarm:'15' },
        { id:'qa-home-early', dateKey:today, time:'09:05', clientName:'مشتری اول', service:'کاشت', status:'done', alarm:'none' },
        { id:'qa-home-next', dateKey:tomorrow, time:'11:07', clientName:'مشتری فردا', service:'ترمیم', status:'pending', appointmentType:'followup', alarm:'30' },
        { id:'qa-home-canceled', dateKey:today, time:'08:00', clientName:'لغوشده', service:'—', status:'canceled' }
      ];
      updateDashboardStats();
      openHomeAppointmentList('today');
      const todayRows = [...document.querySelectorAll('#homeAppointmentDetailsList .home-appt-row')];
      const todayNames = todayRows.map(row => row.querySelector('.home-appt-main strong')?.textContent || '');
      const todaySummary = document.getElementById('homeAppointmentDetailsSummary').textContent;
      const todayExpanded = document.querySelector('[data-home-mode="today"]').getAttribute('aria-expanded') === 'true';
      openHomeAppointmentList('month');
      const monthRows = [...document.querySelectorAll('#homeAppointmentDetailsList .home-appt-row')];
      const monthNames = monthRows.map(row => row.querySelector('.home-appt-main strong')?.textContent || '');
      renderSmartDashboard();
      const upcomingText = document.getElementById('smartUpcomingList').textContent || '';
      return {
        todayCount:document.getElementById('statTodayCount').textContent,
        monthCount:document.getElementById('statMonthCount').textContent,
        todayRows:todayRows.length,
        todaySorted:todayNames[0]==='مشتری اول' && todayNames[1]==='مشتری دوم',
        todaySummaryAccurate:todaySummary.includes('۲ نوبت') && todaySummary.includes('۱ در انتظار') && todaySummary.includes('۱ انجام‌شده'),
        todayExpanded,
        monthRows:monthRows.length,
        monthIncludesFutureDate:monthNames.includes('مشتری فردا'),
        upcomingExcludesToday:!upcomingText.includes('مشتری اول') && upcomingText.includes('مشتری فردا'),
        duplicateCountersRemoved:!document.getElementById('smartUpcoming') && !!document.querySelector('#smartDashboard .smart-dashboard-intro')
      };
    });
    assert(homeDashboardQA.todayRows===2 && homeDashboardQA.todaySorted &&
      homeDashboardQA.todaySummaryAccurate && homeDashboardQA.todayExpanded,
      'Home today summary must show active appointments sorted by exact time and accurate statuses');
    assert(homeDashboardQA.monthRows===3 && homeDashboardQA.monthIncludesFutureDate &&
      homeDashboardQA.upcomingExcludesToday && homeDashboardQA.duplicateCountersRemoved,
      'Home month summary and upcoming panel must distinguish this month from the next seven days without duplicate dashboard counters');
    console.log('Home dashboard:', JSON.stringify(homeDashboardQA));


    // Birthday fields are restored from their independent local snapshot even if
    // the main app record is stale after a close/reopen or an appointment change.
    const birthdayPersistenceQA = await page.evaluate(() => {
      const key = 'مشتری تولد پایدار';
      appData.clientProfiles = { [key]: { name:key, phone:'', clientId:'qa-birthday-client', birthDate:'1375-08-12', birthdayAlertYear:'1405', records:[] } };
      appData.appointments = [{ id:'qa-birthday-appt', dateKey:getTodayKey(), time:'10:07', clientName:key, phone:'', clientId:'qa-birthday-client', service:'کاشت ناخن', status:'pending' }];
      saveData();
      appData.appointments = [];
      saveData();
      const stale = JSON.parse(localStorage.getItem(STORAGE_KEY));
      stale.clientProfiles[key].birthDate = '';
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stale));
      loadData();
      return {
        birthdayRestored: appData.clientProfiles[key]?.birthDate === '1375-08-12',
        appointmentStillDeleted: !appData.appointments.some(a => a.id === 'qa-birthday-appt'),
        separateSnapshotExists: !!localStorage.getItem('dastyare_man_client_birthdays_v1')
      };
    });
    assert(birthdayPersistenceQA.birthdayRestored && birthdayPersistenceQA.appointmentStillDeleted &&
      birthdayPersistenceQA.separateSnapshotExists,
      'Customer birthdays must survive stale app snapshots independently of appointments');

    // Deleting a birthday must synchronously clear the open form, remove the list row,
    // update the count, and remain deleted after the normal load/restore path.
    const birthdayDeleteImmediateQA = await page.evaluate(() => {
      const key = 'مشتری حذف فوری تولد';
      appData.clientProfiles = {
        [key]: { name:key, phone:'', clientId:'qa-birthday-delete-client', birthDate:'1375-08-12', birthdayAlertYear:'1405', records:[] }
      };
      appData.reminders = [{ id:'qa-birthday-delete-reminder', birthdayClientKey:key, birthdayYear:1405, enabled:true }];
      saveData();
      document.getElementById('clientRecordKey').value = key;
      document.getElementById('clientBirthdayYear').value = '۱۳۷۵';
      document.getElementById('clientBirthdayMonth').value = '۰۸';
      document.getElementById('clientBirthdayDay').value = '۱۲';
      renderClientBirthdays();
      window.confirm = () => true;
      deleteClientBirthday(key);
      const rowGone = ![...document.querySelectorAll('#clientBirthdaysList [data-client-birthday-key]')]
        .some(row => row.dataset.clientBirthdayKey === encodeURIComponent(key));
      const countUpdated = document.getElementById('clientBirthdayCount').textContent.includes('۰');
      const fieldsCleared = ['clientBirthdayYear','clientBirthdayMonth','clientBirthdayDay']
        .every(id => document.getElementById(id).value === '');
      const reminderRemoved = !appData.reminders.some(r => r && r.birthdayClientKey === key);
      const recordPreserved = !!appData.clientProfiles[key] && !appData.clientProfiles[key].birthDate;
      const tombstoneSaved = !!JSON.parse(localStorage.getItem('dastyare_man_client_birthday_deleted_v1') || '{}')[key];
      loadData();
      return {
        rowGone, countUpdated, fieldsCleared, reminderRemoved, recordPreserved, tombstoneSaved,
        remainsDeletedAfterReload: !appData.clientProfiles[key]?.birthDate
      };
    });
    assert(birthdayDeleteImmediateQA.rowGone && birthdayDeleteImmediateQA.countUpdated &&
      birthdayDeleteImmediateQA.fieldsCleared && birthdayDeleteImmediateQA.reminderRemoved &&
      birthdayDeleteImmediateQA.recordPreserved && birthdayDeleteImmediateQA.tombstoneSaved &&
      birthdayDeleteImmediateQA.remainsDeletedAfterReload,
      'Birthday deletion must update the UI immediately, cancel its reminder, preserve the customer record, and survive reload');
    console.log('Immediate birthday deletion:', JSON.stringify(birthdayDeleteImmediateQA));

    // Backup round trip: export a valid JSON backup, clear the data, then restore it.
    await page.evaluate(async () => {
      appData.appointments = [{ id:'qa-backup-appt', dateKey:getTodayKey(), time:'15:00', clientName:'مشتری پشتیبان', phone:'09127776655', service:'تست بازیابی', price:123, status:'pending' }];
      appData.notes = [{ id:'qa-backup-note', title:'یادداشت بازیابی', body:'داده آزمایشی' }];
      appData.clientProfiles = { 'qa-photo-client': { name:'مشتری عکس‌دار', phone:'09120001122', photoRef:'qa-photo-ref', records:[] } };
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII='), ch => ch.charCodeAt(0));
      const db = await openClientPhotoDB();
      await new Promise((resolve,reject) => {
        const tx = db.transaction('photos','readwrite');
        tx.objectStore('photos').put(new Blob([bytes],{type:'image/png'}),'qa-photo-ref');
        tx.oncomplete=resolve; tx.onerror=()=>reject(tx.error);
      });
      db.close();
      saveData();
    });
    const downloadPromise = page.waitForEvent('download');
    await page.evaluate(() => exportBackup());
    const download = await downloadPromise;
    const downloadPath = await download.path();
    assert(downloadPath && fs.statSync(downloadPath).size > 0, 'Backup export did not create a file');
    const exported = JSON.parse(fs.readFileSync(downloadPath, 'utf8'));
    assert(exported.appointments.some(a => a.id === 'qa-backup-appt'), 'Export omitted appointment data');
    assert(exported.notes.some(n => n.id === 'qa-backup-note'), 'Export omitted notes');
    assert(exported._photoArchive?.some(photo => photo.id === 'qa-photo-ref' && photo.data.startsWith('data:image/png')), 'Export omitted customer photo archive');

    await page.evaluate(async () => {
      appData.appointments=[]; appData.notes=[]; appData.clientProfiles={}; saveData();
      const db=await openClientPhotoDB();
      await new Promise((resolve,reject)=>{const tx=db.transaction('photos','readwrite');tx.objectStore('photos').delete('qa-photo-ref');tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
      db.close();
    });
    const backupInput = page.locator('input[type="file"][accept=".json"]');
    await backupInput.setInputFiles({ name:'qa-restore.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(exported)) });
    await page.waitForFunction(() => appData.appointments.some(a => a.id === 'qa-backup-appt') && appData.notes.some(n => n.id === 'qa-backup-note'), null, { timeout: 15000 });
    const restored = await page.evaluate(async () => {
      const stored = JSON.parse(localStorage.getItem('dastyare_man_final_v7') || '{}');
      const photo = await getClientPhotoBlob('qa-photo-ref');
      return { appointment:stored.appointments?.some(a => a.id === 'qa-backup-appt'), photo:!!photo && photo.type==='image/png' && photo.size>0, profile:stored.clientProfiles?.['qa-photo-client']?.photoRef==='qa-photo-ref' };
    });
    assert(restored.appointment && restored.photo && restored.profile, 'Restored appointment, client photo, or photo reference was not persisted');

    // A malformed backup must be rejected without replacing the valid restored state.
    const malformed = { appointments:'not-an-array' };
    const acceptedMalformed = await page.evaluate(value => validateBackupData(value), malformed);
    assert.strictEqual(acceptedMalformed, false, 'Malformed backup passed validation');

    // Force a real localStorage write failure and require rollback plus an explicit failure.
    const persistenceFailureQA = await page.evaluate(() => {
      saveData();
      const beforeStored = localStorage.getItem(STORAGE_KEY);
      const beforeAppointments = localStorage.getItem('dastyare_man_appointments_v1');
      const beforeAppData = JSON.stringify(appData);
      const originalSetItem = Storage.prototype.setItem;
      let failureCode = '';
      Storage.prototype.setItem = function(key, value) {
        if (key === STORAGE_KEY) throw new DOMException('Injected quota failure', 'QuotaExceededError');
        return originalSetItem.call(this, key, value);
      };
      try {
        appData.notes.unshift({ id:'qa-injected-save-failure', title:'نباید ذخیره شود', body:'failure test' });
        try { saveData(); } catch (error) { failureCode = error && error.code || error.message || 'thrown'; }
      } finally {
        Storage.prototype.setItem = originalSetItem;
      }
      return {
        failedClosed: failureCode === 'MINA_PERSISTENCE_FAILED',
        memoryRolledBack: JSON.stringify(appData) === beforeAppData,
        mainStorageUnchanged: localStorage.getItem(STORAGE_KEY) === beforeStored,
        appointmentStorageUnchanged: localStorage.getItem('dastyare_man_appointments_v1') === beforeAppointments,
        noFalseSuccess: !appData.notes.some(note => note.id === 'qa-injected-save-failure')
      };
    });
    assert(Object.values(persistenceFailureQA).every(Boolean),
      'A forced storage failure must throw, restore the last verified in-memory state, preserve stored snapshots, and never leave the mutation committed');
    console.log('Mina verified persistence failure injection:', JSON.stringify(persistenceFailureQA));

    assert.deepStrictEqual(pageErrors, [], 'Uncaught browser errors were reported');
    console.log(JSON.stringify({
      result:'PASS',
      checks:[
        'offline app launch and local data persistence',
        'appointment create/edit/delete',
        'duplicate appointment prevention',
        'client create/edit/delete',
        'backup export and restore round-trip including customer photos',
        'malformed backup validation',
        'Android Persian online speech configuration and native bridge handoff into Mina',
        'Mina booking from speech transcript',
        'Mina cancel/complete/reschedule/weekly schedule commands'
      ],
      offline,
      appointmentResult,
      duplicateResult,
      clientResult,
      backupBytes:fs.statSync(downloadPath).size
    }, null, 2));
    await context.close();
  } catch (error) {
    console.error(error.stack || String(error));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
})();
