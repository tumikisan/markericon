importScripts('./db.js');

  // --- IndexedDBヘルパー関数ここまで ---
////index.html や db.js を変更したら、必ず sw.txt の CACHE_NAME のバージョンを上げてください（例: v4.1 → v4.2）。これが更新の引き金となります。
// ★ 更新のたびにこのバージョン名を変える（HTML側の APP_VERSION と揃える）
const APP_VERSION = 'v13.6';
const CACHE_NAME = `map-app-cache-${APP_VERSION}`;

// ★ オフラインで表示したいファイルのリスト
const urlsToCache = [
  './',          // index.html (ルートURL)
  './db.js'      // db.js
  // CSSやロゴ画像など、他にキャッシュしたいファイルがあればここに追加
];


  // インストール時にキャッシュを作成
  self.addEventListener('install', event => {
    console.log('Service Worker: Installing...', APP_VERSION);
    event.waitUntil(
      caches.open(CACHE_NAME).then(cache => {
        const requests = urlsToCache.map(url => new Request(url, { cache: 'reload' }));
      return cache.addAll(requests);
    })
    );
  });

  // 新しいService Workerがアクティブになったら、古いキャッシュを削除
//index.html や db.js を変更したら、必ず sw.txt の CACHE_NAME のバージョンを上げてください（例: v4.1 → v4.2）。これが更新の引き金となります。
  self.addEventListener('activate', event => {
    console.log('Service Worker: Activating...');
    // ★★★ ホワイトリスト方式で、保持すべきキャッシュを明示する ★★★
    const cacheWhitelist = [CACHE_NAME];

    event.waitUntil(
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            // ホワイトリストに含まれていないキャッシュ（＝古いバージョンのアプリキャッシュ）を削除
            if (cacheWhitelist.indexOf(cacheName) === -1) {
              console.log('Service Worker: Deleting old cache:', cacheName);
              return caches.delete(cacheName);
            }
          })
        );
      }).then(() => {
        // すべてのクライアント（タブ）の制御を新しいService Workerが引き継ぐ
        console.log('Service Worker: Now ready to handle fetches!');
        return self.clients.claim();
      })
    );
  });

  // fetchイベント（タイムアウト付き Network First 戦略）
  self.addEventListener('fetch', event => {
    const { request } = event;
    const url = new URL(request.url);

    if (request.method !== 'GET') return;

    // ★ Google Mapsの通信はService Workerで処理せず、ブラウザ標準に任せる
    if (url.hostname.includes('googleapis.com') || url.hostname.includes('googleusercontent.com')) {
      return;
    }

    // このアプリ自身（HTMLやdb.jsなど）のリクエスト
    if (url.origin === self.location.origin) {
      event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);

        // 2.5秒でタイムアウトする設定（微弱電波対策）
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);

        const isAppShell = (url.pathname === new URL('./', self.location).pathname) || url.pathname.endsWith('/index.html');
        const fallbackKey = isAppShell ? './' : (url.pathname.endsWith('/db.js') ? './db.js' : request);

        try {
          // 'no-cache' でGitHub Pagesの10分キャッシュを回避し、毎回更新有無を確認
          const networkResponse = await fetch(request, {
            cache: 'no-cache',
            signal: controller.signal
          });
          clearTimeout(timer);

          // 正常に取得できたらオフライン用キャッシュを最新で上書き保存
          if (networkResponse && networkResponse.ok) {
            cache.put(fallbackKey, networkResponse.clone());
          }
          return networkResponse;
        } catch (err) {
          clearTimeout(timer);
          // オフライン、または2.5秒以上かかった時はキャッシュを返す
          const cachedResponse = await cache.match(request, { ignoreSearch: true })
            || await cache.match(fallbackKey);
          if (cachedResponse) return cachedResponse;
          throw err;
        }
      })());
    }
  });

// HTML側からのバージョン問い合わせ・切り替え指示を受け取る
  self.addEventListener('message', event => {
    if (!event.data) return;

    if (event.data.type === 'GET_VERSION') {
      if (event.ports && event.ports[0]) {
        event.ports[0].postMessage({ version: APP_VERSION });
      }
    } else if (event.data.type === 'SKIP_WAITING') {
      self.skipWaiting();
    }
  });
  

  // バックグラウンド同期イベントsync イベント
  self.addEventListener('sync', event => {
    console.log('Service Worker: Sync event received for tag:', event.tag);
    if (event.tag === 'sync-updates') {
      event.waitUntil(syncUpdates());
    }
  });

  // ★★★ 同期処理の実体 ★★★
  async function syncUpdates() {
    console.log('Service Worker: Starting sync process...');
    try {
      // ★★★ dbManager. を付けて呼び出す ★★★
        const queue = await dbManager.getQueue(); 
        if (queue.length === 0) {
            console.log('Service Worker: Queue is empty. Nothing to sync.');
            return;
        }
      // ★★★ 毎回DBから設定を読み込む ★★★
      const WEB_APP_URL = await dbManager.getConfig('webAppUrl');
      const SPREADSHEET_ID = await dbManager.getConfig('spreadsheetId');
      const SECRET_TOKEN = await dbManager.getConfig('secretToken');

      if (!WEB_APP_URL || !SPREADSHEET_ID || !SECRET_TOKEN) {
          throw new Error("Configuration is not available in Service Worker.");
      }
      //const queue = await dbManager.getQueue();
      if (queue.length === 0) {
        console.log('Service Worker: Queue is empty. Nothing to sync.');
        return;
      }
      
      console.log(`Service Worker: Found ${queue.length} items to sync.`);
      
      // サーバーに送るためのデータ形式に変換
      const updates = queue.map(item => ({
	spreadsheetId: item.spreadsheetId,
        row: item.rowNumber,
        status: item.valueToSet
      }));

      // doPostにfetchでリクエストを送信
      const response = await fetch(WEB_APP_URL, {
        method: 'POST',
        mode: 'cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'batchUpdateStatuses',
          token: SECRET_TOKEN,
          updates: updates
        })
      });

      if (!response.ok) {
        throw new Error(`Server responded with status: ${response.status}`);
      }
      
      const result = await response.json();

      if (result.success) {
        console.log('Service Worker: Sync successful! Clearing queue.');
        await dbManager.clearQueue(); 
      } else {
        console.error('Service Worker: Sync failed on server.', result.message);
        // ここでリトライ処理などを実装することも可能
        throw new Error('Server-side sync failed');
      }

    } catch (error) {
      console.error('Service Worker: Sync process failed due to network or other error.', error);
      // エラーを再スローして、ブラウザに同期が失敗したことを伝える
      throw error;
    }
  }
