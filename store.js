/*
  ΑΠΟΘΗΚΗ ΠΕΡΙΕΧΟΜΕΝΟΥ (Firebase, project "stratis-tsigkanes").

  Η δημόσια σελίδα και η διαχείριση μιλούν μόνο με το window.Store.
  Δεν χρησιμοποιείται βιβλιοθήκη της Google: μόνο οι σταθερές διευθύνσεις REST (Firestore v1, Identity Toolkit v1),
  ώστε να μην υπάρχει κώδικας τρίτων που παλιώνει.

  Πού μένουν τα δεδομένα:
    site/main      { json }        όλο το περιεχόμενο, με τις φωτογραφίες ως αναφορές "fs:<id>"
    photos/<id>    { data }        μία φωτογραφία ανά έγγραφο (συμπιεσμένη, κάτω από 1 MB)
    history/<ts>   { json, at }    οι προηγούμενες εκδόσεις (κρατάμε τις 10 τελευταίες)

  ΑΣΦΑΛΕΙΑ: ποιος μπορεί να αλλάξει κάτι το αποφασίζουν οι κανόνες του Firestore (firestore.rules) στον διακομιστή,
  με βάση τη λίστα email στο έγγραφο config/admins. Σύνδεσμος εισόδου μπορεί να σταλεί σε οποιοδήποτε email,
  αλλά μόνο τα email της λίστας μπορούν να αποθηκεύσουν.
*/
(function () {
  var API_KEY = "AIzaSyC-_XBMJ0-87uHIxc2QKzBkaNaI3s2XBEs";
  var PROJECT = "stratis-tsigkanes";
  var ADMIN_PAGE = "https://stratis-tsigkanes.web.app/diaxeirisi.html";
  var KEEP_HISTORY = 10;

  var DOCS = "projects/" + PROJECT + "/databases/(default)/documents";
  var FS = "https://firestore.googleapis.com/v1/" + DOCS;
  var IDT = "https://identitytoolkit.googleapis.com/v1/accounts:";
  var SESSION = "tsigkanes-admin-v1", PENDING = "tsigkanes-pending-email", CACHE = "tsigkanes-cache-v1";
  var DEFAULT = JSON.stringify(window.SITE);
  var idToken = null, idTokenExp = 0;

  /* ---------- βοηθοί ---------- */
  function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function lsSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function fail(msg, code) { var e = new Error(msg); e.code = code; return e; }

  function request(url, opts, ms) {
    opts = opts || {};
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, ms || 15000) : null;
    if (ctl) opts.signal = ctl.signal;
    return fetch(url, opts).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.text().then(function (t) {
        var body = null; try { body = t ? JSON.parse(t) : null; } catch (e) {}
        return { status: r.status, ok: r.ok, body: body };
      });
    }, function (e) { if (timer) clearTimeout(timer); throw fail("Δεν υπάρχει σύνδεση με τον διακομιστή. Ελέγξτε το internet και δοκιμάστε ξανά.", "NETWORK"); });
  }
  function apiError(r) { return (r.body && r.body.error && (r.body.error.message || r.body.error.status)) || ("HTTP " + r.status); }

  /* Φωτογραφίες: τα data: URL πάνε σε δικό τους έγγραφο, στο κυρίως έγγραφο μένει "fs:<id>". */
  function hash(s) {
    var h1 = 0x811c9dc5, h2 = 0x1b873593;
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822519); }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + s.length.toString(36);
  }
  function walk(o, fn) {
    if (Array.isArray(o)) o.forEach(function (v, i) { if (typeof v === "string") o[i] = fn(v); else if (v && typeof v === "object") walk(v, fn); });
    else if (o && typeof o === "object") Object.keys(o).forEach(function (k) { var v = o[k]; if (typeof v === "string") o[k] = fn(v); else if (v && typeof v === "object") walk(v, fn); });
    return o;
  }
  function refsOf(o) { var s = {}; walk(clone(o), function (v) { if (v.slice(0, 3) === "fs:") s[v.slice(3)] = true; return v; }); return s; }

  function resolvePhotos(data, strict) {
    var ids = Object.keys(refsOf(data));
    if (!ids.length) return Promise.resolve(data);
    var map = {}, chunks = [];
    for (var i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
    return Promise.all(chunks.map(function (c) {
      return request(FS + ":batchGet?key=" + API_KEY, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documents: c.map(function (id) { return DOCS + "/photos/" + id; }) })
      }, 20000).then(function (r) {
        if (!r.ok) throw fail("οι φωτογραφίες δεν φορτώθηκαν");
        r.body.forEach(function (x) {
          if (x.found) map[x.found.name.split("/").pop()] = x.found.fields.data.stringValue;
        });
      }).catch(function (e) { if (strict) throw e; });
    })).then(function () {
      return walk(data, function (v) { return v.slice(0, 3) === "fs:" ? (map[v.slice(3)] || null) : v; });
    });
  }

  /* ---------- είσοδος ---------- */
  function session() { return lsGet(SESSION); }
  function getToken() {
    var s = session();
    if (!s) return Promise.reject(fail("Η είσοδος έληξε. Μπείτε ξανά από τον σύνδεσμο στο email σας.", "AUTH"));
    if (idToken && Date.now() < idTokenExp - 60000) return Promise.resolve(idToken);
    return request("https://securetoken.googleapis.com/v1/token?key=" + API_KEY, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(s.refreshToken)
    }).then(function (r) {
      if (!r.ok) { lsSet(SESSION, null); throw fail("Η είσοδος έληξε. Μπείτε ξανά από τον σύνδεσμο στο email σας.", "AUTH"); }
      idToken = r.body.id_token; idTokenExp = Date.now() + Number(r.body.expires_in || 3600) * 1000;
      if (r.body.refresh_token && r.body.refresh_token !== s.refreshToken) lsSet(SESSION, { email: s.email, refreshToken: r.body.refresh_token });
      return idToken;
    });
  }
  function linkParams() {
    var u = new URL(location.href), p = u.searchParams;
    if (!p.get("oobCode") && p.get("link")) { try { p = new URL(p.get("link")).searchParams; } catch (e) {} }
    return p.get("mode") === "signIn" && p.get("oobCode") ? p.get("oobCode") : null;
  }
  function cleanUrl() { try { history.replaceState(null, "", location.pathname); } catch (e) {} }

  function authed(method, path, body) {
    return getToken().then(function (t) {
      return request(FS + path, {
        method: method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + t },
        body: body ? JSON.stringify(body) : undefined
      }, 60000);
    }).then(function (r) {
      if (r.status === 403) throw fail("Αυτό το email δεν έχει δικαίωμα αλλαγών στη σελίδα.", "DENIED");
      if (r.status === 401) { lsSet(SESSION, null); throw fail("Η είσοδος έληξε. Μπείτε ξανά από τον σύνδεσμο στο email σας.", "AUTH"); }
      if (!r.ok) throw fail("Η αποθήκευση απέτυχε (" + apiError(r) + "). Δοκιμάστε ξανά σε λίγο.");
      return r.body;
    });
  }
  function str(v) { return { stringValue: v }; }

  function listHistory() {
    return authed("GET", "/history?pageSize=300").then(function (b) {
      return ((b && b.documents) || []).map(function (d) {
        return { id: d.name.split("/").pop(), json: d.fields.json.stringValue, at: Number(d.fields.at && d.fields.at.integerValue) || 0 };
      }).sort(function (a, b) { return b.at - a.at; });
    });
  }

  window.Store = {
    mode: "live",

    /* Δημόσια ανάγνωση. Αν ο διακομιστής δεν απαντήσει, δείχνει την τελευταία γνωστή εκδοχή ή το περιεχόμενο της σελίδας. */
    /* Με { strict: true } (διαχείριση) δεν δέχεται εφεδρικό περιεχόμενο: ή φορτώνει από τον διακομιστή ή αποτυγχάνει. */
    load: function (opts) {
      var strict = !!(opts && opts.strict);
      var p = request(FS + "/site/main?key=" + API_KEY, {}, strict ? 20000 : 8000).then(function (r) {
        if (r.status === 404) return JSON.parse(DEFAULT);
        if (!r.ok) throw fail(apiError(r));
        var json = r.body.fields.json.stringValue;
        lsSet(CACHE, json);
        return resolvePhotos(JSON.parse(json), strict);
      });
      if (strict) return p;
      return p.catch(function () {
        var c = lsGet(CACHE);
        return c ? resolvePhotos(JSON.parse(c)) : JSON.parse(DEFAULT);
      });
    },

    save: function (data) {
      var d = clone(data), photos = {};
      walk(d, function (v) {
        if (v.slice(0, 11) === "data:image/") { var id = hash(v); photos[id] = v; return "fs:" + id; }
        return v;
      });
      var json = JSON.stringify(d), now = Date.now();
      var ids = Object.keys(photos);
      /* 1. Οι νέες φωτογραφίες, σε δόσεις ώστε κάθε αίτημα να μένει μικρό. */
      var uploads = Promise.resolve(), batch = [], size = 0, batches = [];
      ids.forEach(function (id) {
        if (size + photos[id].length > 6e6 && batch.length) { batches.push(batch); batch = []; size = 0; }
        batch.push(id); size += photos[id].length;
      });
      if (batch.length) batches.push(batch);
      batches.forEach(function (b) {
        uploads = uploads.then(function () {
          return authed("POST", ":commit", { writes: b.map(function (id) {
            return { update: { name: DOCS + "/photos/" + id, fields: { data: str(photos[id]) } } };
          }) });
        });
      });
      /* 2. Το κυρίως έγγραφο και η προηγούμενη εκδοχή στο ιστορικό, μαζί (ή όλα ή τίποτα). */
      return uploads.then(function () {
        return request(FS + "/site/main?key=" + API_KEY, {}, 15000);
      }).then(function (r) {
        var writes = [{ update: { name: DOCS + "/site/main", fields: { json: str(json), at: { integerValue: String(now) } } } }];
        if (r.ok && r.body && r.body.fields) {
          var id = String(now).padStart(15, "0");
          writes.push({ update: { name: DOCS + "/history/" + id, fields: { json: r.body.fields.json, at: { integerValue: String(now) } } } });
        }
        return authed("POST", ":commit", { writes: writes });
      }).then(function () {
        lsSet(CACHE, json);
        /* 3. Καθαρισμός: παλιές εκδοχές πέρα από τις 10 και φωτογραφίες που δεν χρειάζεται κανείς. Αν αποτύχει, δεν πειράζει. */
        return listHistory().then(function (hist) {
          var keep = hist.slice(0, KEEP_HISTORY), drop = hist.slice(KEEP_HISTORY);
          var used = refsOf(d);
          keep.forEach(function (h) { try { Object.assign(used, refsOf(JSON.parse(h.json))); } catch (e) {} });
          return authed("GET", "/photos?pageSize=300&mask.fieldPaths=none").then(function (b) {
            var writes = drop.map(function (h) { return { "delete": DOCS + "/history/" + h.id }; });
            ((b && b.documents) || []).forEach(function (x) { var id = x.name.split("/").pop(); if (!used[id]) writes.push({ "delete": x.name }); });
            return writes.length ? authed("POST", ":commit", { writes: writes.slice(0, 450) }) : null;
          });
        }).catch(function () {});
      });
    },

    history: function () {
      return listHistory().then(function (h) { return h.slice(0, KEEP_HISTORY).map(function (x) { return { id: x.id, at: x.at }; }); });
    },
    restore: function (id) {
      return authed("GET", "/history/" + id).then(function (b) { return resolvePhotos(JSON.parse(b.fields.json.stringValue)); });
    },
    /* Στην κανονική λειτουργία δεν σβήνει τίποτα: δίνει το αρχικό περιεχόμενο, που ισχύει μόνο αν πατηθεί «Αποθήκευση». */
    reset: function () { return Promise.resolve(JSON.parse(DEFAULT)); },

    /* ---------- είσοδος με σύνδεσμο email ---------- */
    currentUser: function () { var s = session(); return s ? s.email : null; },

    /* Αν η σελίδα άνοιξε από τον σύνδεσμο του email, ολοκληρώνει την είσοδο. */
    hasSignInLink: function () { return !!linkParams(); },
    finishSignIn: function (emailTyped) {
      var code = linkParams();
      if (!code) return Promise.resolve(null);
      var email = (emailTyped || lsGet(PENDING) || "").trim().toLowerCase();
      if (!email) return Promise.reject(fail("Γράψτε το email στο οποίο ήρθε ο σύνδεσμος, για επιβεβαίωση.", "NEED_EMAIL"));
      return request(IDT + "signInWithEmailLink?key=" + API_KEY, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email, oobCode: code })
      }).then(function (r) {
        if (!r.ok) {
          var m = apiError(r);
          cleanUrl();
          if (/INVALID_EMAIL/.test(m)) throw fail("Το email δεν ταιριάζει με αυτό που έλαβε τον σύνδεσμο.", "BAD_LINK");
          throw fail("Ο σύνδεσμος έληξε ή χρησιμοποιήθηκε ήδη. Ζητήστε νέο σύνδεσμο.", "BAD_LINK");
        }
        idToken = r.body.idToken; idTokenExp = Date.now() + Number(r.body.expiresIn || 3600) * 1000;
        lsSet(SESSION, { email: r.body.email, refreshToken: r.body.refreshToken });
        lsSet(PENDING, null);
        cleanUrl();
        return r.body.email;
      });
    },

    signIn: function (email) {
      email = String(email || "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return Promise.reject(fail("Γράψτε ένα σωστό email.", "BAD_EMAIL"));
      return request(IDT + "sendOobCode?key=" + API_KEY, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Firebase-Locale": "el" },
        body: JSON.stringify({ requestType: "EMAIL_SIGNIN", email: email, continueUrl: ADMIN_PAGE, canHandleCodeInApp: true })
      }).then(function (r) {
        if (!r.ok) {
          if (/QUOTA|EXCEED|TOO_MANY/i.test(apiError(r))) throw fail("Στάλθηκαν πολλά email σήμερα. Δοκιμάστε ξανά αύριο.", "QUOTA");
          throw fail("Το email δεν στάλθηκε (" + apiError(r) + "). Δοκιμάστε ξανά σε λίγο.");
        }
        lsSet(PENDING, email);
        return { entered: false };
      });
    },
    signOut: function () { lsSet(SESSION, null); idToken = null; return Promise.resolve(); }
  };
})();
