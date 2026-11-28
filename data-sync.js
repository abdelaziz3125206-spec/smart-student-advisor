(function () {
  if (window.__SSA_DATA_SYNC__) return;
  window.__SSA_DATA_SYNC__ = true;

  const DB_NAME = 'SmartStudentAdvisorDB';
  const DB_VERSION = 1;
  const STORE_STATE = 'app_state';
  const STORE_UPDATES = 'remote_updates';

  const TRACKED_PREFIXES = [
    'isef_',
    'ssa_'
  ];

  function isTrackedKey(key) {
    return typeof key === 'string' && TRACKED_PREFIXES.some(p => key.startsWith(p));
  }

  // 1. فتح قاعدة بيانات IndexedDB الدائمة
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB not supported'));
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_STATE)) {
          db.createObjectStore(STORE_STATE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_UPDATES)) {
          db.createObjectStore(STORE_UPDATES, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveKeyToIDB(key, value) {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_STATE, 'readwrite');
      tx.objectStore(STORE_STATE).put({ key, value, updatedAt: Date.now() });
    } catch (e) {}
  }

  async function removeKeyFromIDB(key) {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_STATE, 'readwrite');
      tx.objectStore(STORE_STATE).delete(key);
    } catch (e) {}
  }

  // 2. اعتراض setItem و removeItem لحفظ كل تغيير تلقائياً في IndexedDB
  const origSetItem = localStorage.setItem.bind(localStorage);
  const origRemoveItem = localStorage.removeItem.bind(localStorage);

  localStorage.setItem = function (key, value) {
    origSetItem(key, value);
    if (isTrackedKey(key)) {
      saveKeyToIDB(key, value);
    }
  };

  localStorage.removeItem = function (key) {
    origRemoveItem(key);
    if (isTrackedKey(key)) {
      removeKeyFromIDB(key);
    }
  };

  // مزامنة جميع المفاتيح الحالية + استعادة البيانات إذا مُسح localStorage
  async function syncAndRestoreUserData() {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_STATE, 'readonly');
      const store = tx.objectStore(STORE_STATE);
      const allRecords = await new Promise((res) => {
        const r = store.getAll();
        r.onsuccess = () => res(r.result || []);
        r.onerror = () => res([]);
      });

      let restoredCount = 0;
      allRecords.forEach(rec => {
        if (isTrackedKey(rec.key) && localStorage.getItem(rec.key) === null) {
          origSetItem(rec.key, rec.value);
          restoredCount++;
        }
      });

      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (isTrackedKey(k)) {
          saveKeyToIDB(k, localStorage.getItem(k));
        }
      }

      if (restoredCount > 0 && typeof window.initApp === 'function') {
        window.initApp();
      }
    } catch (e) {}
  }

  // الوصول الآمن لقواعد البيانات سواء عُرّفت بـ const أو على window
  function getTargetDatabases() {
    const scholList = (typeof scholarshipsDB !== 'undefined' && Array.isArray(scholarshipsDB))
      ? scholarshipsDB
      : (Array.isArray(window.scholarshipsDB) ? window.scholarshipsDB : null);

    const compList = (typeof competitionsDB !== 'undefined' && Array.isArray(competitionsDB))
      ? competitionsDB
      : (Array.isArray(window.competitionsDB) ? window.competitionsDB : null);

    return { scholList, compList };
  }

  // 3. دمج المنح والمسابقات الجديدة في التطبيق وتحديث الواجهة
  function mergeUpdatesIntoApp(data, announce) {
    if (!data || typeof data !== 'object') return;
    let addedCount = 0;
    const { scholList, compList } = getTargetDatabases();

    if (Array.isArray(data.scholarships) && scholList) {
      data.scholarships.forEach(item => {
        const idx = scholList.findIndex(x => x.id === item.id);
        if (idx === -1) {
          scholList.unshift(item);
          addedCount++;
        } else {
          scholList[idx] = { ...scholList[idx], ...item };
        }
      });
    }

    if (Array.isArray(data.competitions) && compList) {
      data.competitions.forEach(item => {
        const idx = compList.findIndex(x => x.id === item.id);
        if (idx === -1) {
          compList.unshift(item);
          addedCount++;
        } else {
          compList[idx] = { ...compList[idx], ...item };
        }
      });
    }

    if (typeof window.renderScholarships === 'function') window.renderScholarships();
    if (typeof window.renderCompetitions === 'function') window.renderCompetitions();

    if (announce && addedCount > 0 && typeof window.triggerMotivationToast === 'function') {
      window.triggerMotivationToast(
        `✨ تم تحميل تحديث تلقائي: إضافة ${addedCount} فرص/مسابقات جديدة!`,
        `✨ Auto-Update Loaded: ${addedCount} new scholarships/competitions added!`
      );
    }
  }

  // 4. فحص ملف app-data.json تلقائياً عند الاتصال بالإنترنت أو استخدام النسخة المخزنة أوفلاين
  async function checkForAutoUpdates() {
    let cachedData = null;
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_UPDATES, 'readonly');
      cachedData = await new Promise((res) => {
        const r = tx.objectStore(STORE_UPDATES).get('latest_catalog');
        r.onsuccess = () => res(r.result ? r.result.payload : null);
        r.onerror = () => res(null);
      });
      if (cachedData) mergeUpdatesIntoApp(cachedData, false);
    } catch (e) {}

    if (!navigator.onLine) return;

    try {
      const response = await fetch(`./app-data.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) return;
      const freshData = await response.json();

      const prevVersion = localStorage.getItem('ssa_catalog_version') || '';
      const isNewVersion = freshData.version && freshData.version !== prevVersion;

      const db = await openDB();
      const tx = db.transaction(STORE_UPDATES, 'readwrite');
      tx.objectStore(STORE_UPDATES).put({ id: 'latest_catalog', payload: freshData, syncedAt: Date.now() });

      origSetItem('ssa_catalog_version', freshData.version || '1.0.0');
      mergeUpdatesIntoApp(freshData, isNewVersion);
    } catch (e) {}
  }

  // 5. تصدير واستيراد ملف النسخة الاحتياطية (student-backup.json)
  window.exportStudentBackupFile = function () {
    const backup = {
      app: 'SmartStudentAdvisor',
      exportedAt: new Date().toISOString(),
      data: {}
    };
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (isTrackedKey(k)) backup.data[k] = localStorage.getItem(k);
    }
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `student-advisor-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  window.importStudentBackupFile = function (file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (e) {
      try {
        const parsed = JSON.parse(e.target.result);
        const entries = parsed.data || parsed;
        Object.entries(entries).forEach(([k, v]) => {
          if (isTrackedKey(k) && typeof v === 'string') {
            localStorage.setItem(k, v);
          }
        });
        alert('✅ تم استعادة جميع بياناتك وتقدمك بنجاح!');
        location.reload();
      } catch (err) {
        alert('❌ ملف النسخة الاحتياطية غير صالح.');
      }
    };
    reader.readAsText(file);
  };

  // إضافة أزرار النسخ الاحتياطي داخل صفحة حسابي تلقائياً
  function injectBackupControls() {
    const profView = document.getElementById('v-profile');
    if (!profView || document.getElementById('ssa-backup-card')) return;

    const card = document.createElement('div');
    card.id = 'ssa-backup-card';
    card.className = 'ssa-card';
    card.innerHTML = `
      <strong style="display:block;font-size:14.5px;margin-bottom:6px;color:#101D36;">💾 النسخ الاحتياطي التلقائي وملف البيانات</strong>
      <p style="font-size:12px;color:#5A6882;margin:0 0 10px;">يتم حفظ تقدمك تلقائياً في قاعدة بيانات التطبيق، ويمكنك تنزيل نسخة احتياطية كملف JSON أو استعادتها في أي وقت:</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <button type="button" onclick="exportStudentBackupFile()" class="action-btn" style="margin:0;font-size:12.5px;">⬇️ حفظ ملف بياناتي</button>
        <label class="action-btn" style="margin:0;font-size:12.5px;text-align:center;cursor:pointer;background:#101D36 !important;">
          ⬆️ استعادة ملف
          <input type="file" accept=".json" style="display:none;" onchange="importStudentBackupFile(this.files[0])">
        </label>
      </div>
    `;
    profView.appendChild(card);
  }

  window.addEventListener('online', checkForAutoUpdates);
  window.addEventListener('DOMContentLoaded', async () => {
    await syncAndRestoreUserData();
    await checkForAutoUpdates();
    setTimeout(injectBackupControls, 300);
  });
})();
