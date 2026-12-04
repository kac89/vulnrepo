import { Injectable } from '@angular/core';
import { Router } from '@angular/router';
import { v4 as uuid } from 'uuid';
import { Observable } from 'rxjs';

import { MessageService } from './message.service';
import { MatDialog } from '@angular/material/dialog';
import { Subject } from 'rxjs';
import { ApiService } from './api.service';
import { MatSnackBar } from '@angular/material/snack-bar';
import { SessionstorageserviceService } from "./sessionstorageservice.service"
import { CurrentdateService } from './currentdate.service';
import { CryptoUtilsService } from './crypto-utils.service';
import { KeyVaultService } from './key-vault.service';
import { ReportSchemaService } from './report-schema.service';
import { UtilsService } from './utils.service';
import { DraftService } from './draft.service';

// One save event, stripped of the report it belongs to. See getHistoryActivity.
export interface HistoryActivityEntry {
  report_id: string;
  report_name: string;
  ts: number;
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

@Injectable({
  providedIn: 'root'
})
export class IndexeddbService {

  reportlist = [];

  private decryptstatusObs = new Subject<any>();
  public changesStatus = new Subject<any>();

  constructor(public router: Router, private messageService: MessageService, public dialog: MatDialog,
    private apiService: ApiService, private snackBar: MatSnackBar, public sessionsub: SessionstorageserviceService,
    private currentdateService: CurrentdateService, private cryptoUtils: CryptoUtilsService,
    private keyVault: KeyVaultService, private reportSchema: ReportSchemaService,
    private utilsService: UtilsService, private draftService: DraftService) {

    this.updateEncStatus(false);
    /*
    const test = [
      {
        report_id: '07f8026e-23c9-40f8-9001-53c3240a2c7d',
        report_name: 'Testing security infrastructure apple.com',
        report_createdate: 1541259311298,
        encrypted_data: 'encdata'
      },
      {
        report_id: '64f8026e-23c9-40f8-9001-53c3240a2c7d',
        report_name: 'PCI DSS Security report',
        report_createdate: 1541260948293,
        encrypted_data: 'encdata'
      }
    ];

    this.reportlist.push(test);
    this.Obsreportlist.next(test);
    */
  }

  // ── Storage plumbing ─────────────────────────────────────────────────
  //
  // Every database this app owns, and the single object store inside each.
  // Declared once because the open/upgrade dance used to be written out at
  // each of ~30 call sites, and the shapes had already drifted: the 'api'
  // store was created as `createObjectStore('api')` on the save path and
  // `createObjectStore('api', { autoIncrement: true })` on the read path, so
  // whichever ran first on a fresh profile decided what the store actually
  // was. (Both happen to be out-of-line stores and every access passes an
  // explicit key, so the generator was never used and nothing broke — but the
  // next such divergence would not have been harmless.) One registry means a
  // store has exactly one definition.
  //
  // All six are at version 1. Adding a store to an existing database needs a
  // version bump here AND an upgrade path; new state has so far been given its
  // own database instead (see DraftService, ImportVectorService) precisely to
  // avoid migrating 'vulnrepo-db' under users' reports.
  private static readonly STORES = {
    reports:   { db: 'vulnrepo-db',         store: 'reports',          options: { autoIncrement: true } },
    history:   { db: 'vulnrepo-db-history', store: 'reports-history',  options: { autoIncrement: true } },
    api:       { db: 'vulnrepo-api',        store: 'api',              options: { autoIncrement: false } },
    profiles:  { db: 'vulnrepo-profiles',   store: 'report-profiles',  options: { autoIncrement: true } },
    templates: { db: 'vulnrepo-templates',  store: 'report-templates', options: { autoIncrement: true } },
    ollama:    { db: 'vulnrepo-ollama',     store: 'report-ollama',    options: { autoIncrement: false } }
  } as const;

  /**
   * Run one transaction against one store, then close the connection.
   *
   * `body` receives the store and this promise's own settle functions, and may
   * return a callback to run when the transaction completes. The call sites
   * genuinely disagree about *when* a result is known — a `getAll` knows it in
   * `request.onsuccess`, a `put` only once the transaction commits, and the
   * cursor scans resolve early on a match and fall back to a not-found value
   * at the end — so the helper stays out of that decision rather than forcing
   * one policy and changing behaviour.
   *
   * What it does enforce, uniformly and for the first time: the connection is
   * closed on every exit path, a failed open rejects instead of hanging the
   * promise forever, and a failed or aborted transaction rejects. That last
   * one matters most — a write that hit QuotaExceededError used to settle
   * nothing and report nothing, which is how history snapshots could stop
   * being recorded in complete silence.
   */
  private withStore<T>(
    which: keyof typeof IndexeddbService.STORES,
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore, resolve: (value: T) => void, reject: (reason?: any) => void) => (() => void) | void
  ): Promise<T> {
    const spec = IndexeddbService.STORES[which];

    return new Promise<T>((resolve, reject) => {
      const open = window.indexedDB.open(spec.db, 1);

      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(spec.store)) {
          db.createObjectStore(spec.store, spec.options);
        }
      };

      // Private-mode browsing and a storage-denied profile both land here.
      open.onerror = () => reject(open.error ?? new Error('indexeddb open failed: ' + spec.db));
      open.onblocked = () => reject(new Error('indexeddb open blocked: ' + spec.db));

      open.onsuccess = () => {
        const db = open.result;
        let tx: IDBTransaction;
        try {
          tx = db.transaction(spec.store, mode);
        } catch (err) {
          db.close();
          reject(err);
          return;
        }

        let onComplete: (() => void) | void;
        try {
          onComplete = body(tx.objectStore(spec.store), resolve, reject);
        } catch (err) {
          db.close();
          reject(err);
          return;
        }

        tx.oncomplete = () => { db.close(); if (onComplete) { onComplete(); } };
        tx.onerror = () => { db.close(); reject(tx.error ?? new Error('indexeddb transaction failed')); };
        tx.onabort = () => { db.close(); reject(tx.error ?? new Error('indexeddb transaction aborted')); };
      };
    });
  }

  /** Store one record under a generated key, resolving once it is committed. */
  private putRecord(which: keyof typeof IndexeddbService.STORES, value: any): Promise<boolean> {
    return this.withStore<boolean>(which, 'readwrite', (store, resolve) => {
      store.put(value);
      return () => resolve(true);
    });
  }

  /** Replace the record at `key`, resolving once it is committed. */
  private putRecordAtKey(which: keyof typeof IndexeddbService.STORES, value: any, key: any): Promise<boolean> {
    return this.withStore<boolean>(which, 'readwrite', (store, resolve) => {
      store.put(value, key);
      return () => resolve(true);
    });
  }

  /** Delete the record at `key`, resolving once the delete is committed. */
  private deleteRecord(which: keyof typeof IndexeddbService.STORES, key: any): Promise<boolean> {
    return this.withStore<boolean>(which, 'readwrite', (store, resolve) => {
      store.delete(key);
      return () => resolve(true);
    });
  }

  /**
   * Walk a store and hand each record to `visit`.
   *
   * `visit` returning false stops the walk early; the transaction then
   * completes normally and the promise resolves with `whenDone()`. A `visit`
   * that resolves the promise itself wins over `whenDone`, since the first
   * settle of a promise is the one that counts — that is how the lookups below
   * return a hit early and a not-found marker otherwise.
   */
  private scanStore<T>(
    which: keyof typeof IndexeddbService.STORES,
    visit: (key: any, value: any, resolve: (value: T) => void) => boolean | void,
    whenDone: () => T
  ): Promise<T> {
    return this.withStore<T>(which, 'readonly', (store, resolve) => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { return; }
        if (visit(cursor.primaryKey, cursor.value, resolve) === false) { return; }
        cursor.continue();
      };
      return () => resolve(whenDone());
    });
  }

  // ── Reports ───────────────────────────────────────────────────────

  getReports() {
    return this.withStore<any>('reports', 'readonly', (store, resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = (e) => reject(e);
    });
  }

  setProfile(base_array, profile) {

    if (profile) {

      base_array.report_settings.report_logo.logo = profile.logo;
      base_array.report_settings.report_logo.width = profile.logow;
      base_array.report_settings.report_logo.height = profile.logoh;

      base_array.researcher[0].reportername = profile.ResName;
      base_array.researcher[0].reportersocial = profile.ResSocial;
      base_array.researcher[0].reporterwww = profile.ResWeb;
      base_array.researcher[0].reporteremail = profile.ResEmail;

      base_array.report_settings.report_theme = profile.theme;

      base_array.report_settings.report_css = profile.report_css;
      base_array.report_settings.report_html = profile.report_custom_content;
      base_array.report_settings.report_video_embed = profile.video_embed;
      base_array.report_settings.report_remove_lastpage = profile.remove_lastpage;
      base_array.report_settings.report_remove_issuestatus = profile.remove_issueStatus;
      base_array.report_settings.report_remove_issuecvss = profile.remove_issuecvss;
      base_array.report_settings.report_remove_issuecve = profile.remove_issuecve;
      base_array.report_settings.report_remove_researchers = profile.remove_researcher;
      base_array.report_settings.report_changelog_page = profile.remove_changelog;
      base_array.report_settings.report_remove_issuetags = profile.remove_tags;
      base_array.report_settings.report_parsing_desc = profile.report_parsing_desc;
      base_array.report_settings.report_parsing_poc_markdown = profile.report_parsing_poc_markdown;

    }

    return base_array;

  }

  async addnewReport(title: string, pass: string, profile: any): Promise<boolean> {

    if (!title || !pass) {
      this.failCreate('A report needs both a title and a key.');
      return false;
    }

    // A key containing whitespace cannot be used. This used to be a
    // console.log and a silent return: "Save report" did nothing, said
    // nothing, and the strength meter had already rated such a key Strong
    // because it counts a space as a special character. The form now blocks
    // it at type time; this is the backstop, and it speaks.
    if (/\s/.test(pass)) {
      this.failCreate('A security key cannot contain spaces.');
      return false;
    }



    //        report_vulns: [
    //          {
    //            title: '[XSS] Cross site scripting vulnerability',
    //            poc: '',
    //            files: [],
    //            desc: 'desc',
    //            severity: 'Medium',
    //            status: 1,
    //            ref: 'https://www.owasp.org/',
    //            cvss: '4.3',
    //            cve: '',
    //            tags: [],
    //            bounty: [],
    //            date: today
    //          },
    //          {
    //            title: '[XSS] DOM',
    //            poc: '',
    //            files: [],
    //            desc: 'desc',
    //            severity: 'Medium',
    //            status: 1,
    //            ref: 'https://www.owasp.org/',
    //            cvss: '4.3',
    //            cve: '',
    //            tags: [],
    //            bounty: [],
    //            date: today
    //          }
    //        ],


    const defaultContent = `### Methodology and Standards:

* OSTTMM(Open Source Security Testing Methodology Manual)
* OWASP(Open Web Application Security Project)
* ISSAF(Information Systems Security Assessment Framework)
* WASC-TC(Web Application Security Consortium Threat Classification)
* PTF(Penetration Testing Framework)
* OISSG(Information Systems Security Assessment Framework)
* NIST SP800-115(Technical Guide to Information Security Testing and Assessment)
`;

    const today: number = Date.now();

    let empty_vulns = {
      report_vulns: [],
      report_scope: '',
      report_assets: [],
      report_summary: '',
      report_changelog: [
        {
          date: today,
          desc: 'Create report: \"' + title + '\".'
        }
      ],
      report_version: 0,
      report_metadata: {
        starttest: today,
        endtest: ''
      },
      researcher: [
        {
          reportername: '',
          reportersocial: '',
          reporterwww: '',
          reporteremail: ''
        }
      ],
      report_settings: {
        report_html: defaultContent,
        report_logo: {
          logo: '',
          width: 600,
          height: 500
        },
        report_theme: 'white',
        report_video_embed: true,
        report_remove_lastpage: false,
        report_remove_issuestatus: false,
        report_remove_issuecvss: true,
        report_remove_issuecve: true,
        report_remove_researchers: false,
        report_changelog_page: false,
        report_remove_issuetags: false,
        report_parsing_desc: false,
        report_parsing_poc_markdown: true
      }
    };

    // check profile and set profile
    empty_vulns = this.setProfile(empty_vulns, profile);

    // Encrypt
    const ciphertext = await this.cryptoUtils.encrypt(JSON.stringify(empty_vulns), pass);
    const reportId = uuid();
    const data = {
      report_id: reportId,
      report_name: title,
      report_createdate: today,
      report_lastupdate: '',
      encrypted_data: ciphertext
    };

    // Awaited: the report list is read back by the page we navigate to, so
    // leaving the write in flight was a race against our own redirect. A
    // failed write now says so instead of redirecting to a list the report
    // never made it into.
    try {
      await this.putRecord('reports', data);
    } catch (err) {
      console.log(err);
      this.failCreate('Could not write the report to browser storage. It was not created.');
      return false;
    }

    this.keyVault.set(reportId, pass);
    this.router.navigate(['/my-reports']);

    return true;

  }

  // One place where "the report was not created" becomes something the user
  // can actually see. Every early return out of the two create paths goes
  // through it, so no create can fail in silence again.
  private failCreate(message: string) {
    this.snackBar.open(message, 'OK', {
      duration: 5000,
      panelClass: ['notify-snackbar-fail']
    });
  }

  async addnewReportonAPI(apiurl: string, apikey: string, title: string, pass: string, profile: any): Promise<boolean> {

    if (!title || !pass) {
      this.failCreate('A report needs both a title and a key.');
      return false;
    }

    if (/\s/.test(pass)) {
      this.failCreate('A security key cannot contain spaces.');
      return false;
    }

    const defaultContent = `### Methodology and Standards:

* OSTTMM(Open Source Security Testing Methodology Manual)
* OWASP(Open Web Application Security Project)
* ISSAF(Information Systems Security Assessment Framework)
* WASC-TC(Web Application Security Consortium Threat Classification)
* PTF(Penetration Testing Framework)
* OISSG(Information Systems Security Assessment Framework)
* NIST SP800-115(Technical Guide to Information Security Testing and Assessment)
`;

    const today: number = Date.now();

    let empty_vulns = {
      report_vulns: [],
      report_scope: '',
      report_assets: [],
      report_summary: '',
      report_changelog: [
        {
          date: today,
          desc: 'Create report: \"' + title + '\".'
        }
      ],
      report_version: 0,
      report_metadata: {
        starttest: today,
        endtest: ''
      },
      researcher: [
        {
          reportername: '',
          reportersocial: '',
          reporterwww: '',
          reporteremail: ''
        }
      ],
      report_settings: {
        report_html: defaultContent,
        report_logo: {
          logo: '',
          width: 600,
          height: 500
        }
      }
    };

    // check profile and set profile
    empty_vulns = this.setProfile(empty_vulns, profile);

    // Encrypt
    const ciphertext = await this.cryptoUtils.encrypt(JSON.stringify(empty_vulns), pass);
    const reportid = uuid();
    const data = {
      report_id: reportid,
      report_name: title,
      report_createdate: today,
      report_lastupdate: '',
      encrypted_data: ciphertext
    };


    // Awaited, so the caller learns whether the report exists. An
    // unreachable host used to fall off the end of an un-caught .then()
    // and leave the form looking like nothing had happened.
    try {
      // tslint:disable-next-line:max-line-length
      const resp = await this.apiService.APISend(apiurl, apikey, 'savereport', 'reportdata=' + btoa(JSON.stringify(data)));

      if (!resp) {
        this.failCreate('No answer from ' + apiurl + '. The report was not created.');
        return false;
      }

      if (resp.STORAGE === 'NOSPACE') {
        this.failCreate('API ERROR: NO SPACE LEFT! The report was not created.');
        return false;
      }

      this.keyVault.set(reportid, pass);
      this.router.navigate(['/my-reports']);
      return true;

    } catch {
      this.failCreate('Could not reach ' + apiurl + '. The report was not created.');
      return false;
    }

  }


  importReport(data) {
    return new Promise<any>((resolve) => {
      const result = this.reportSchema.validateReportFile(data);
      if (!result.valid) {
        this.snackBar.open('Import rejected: ' + result.error, 'OK', {
          duration: 4000,
          panelClass: ['notify-snackbar-fail']
        });
        resolve(false);
        return;
      }

      this.putRecord('reports', result.data)
        .then(() => resolve(true))
        .catch(err => {
          console.log(err);
          this.snackBar.open('Import failed: could not write to browser storage.', 'OK', {
            duration: 4000,
            panelClass: ['notify-snackbar-fail']
          });
          resolve(false);
        });
    });
  }



  importReportfromfile(data) {
    const result = this.reportSchema.validateReportFile(data);
    if (!result.valid) {
      this.snackBar.open('Import rejected: ' + result.error, 'OK', {
        duration: 4000,
        panelClass: ['notify-snackbar-fail']
      });
      return;
    }

    this.putRecord('reports', result.data).catch(err => {
      console.log(err);
      this.snackBar.open('Import failed: could not write to browser storage.', 'OK', {
        duration: 4000,
        panelClass: ['notify-snackbar-fail']
      });
    });

  }


  importReportfromfileSettings(data) {
    const result = this.reportSchema.validateReportObject(data);
    if (!result.valid) {
      this.snackBar.open('Backup entry skipped: ' + result.error, 'OK', {
        duration: 4000,
        panelClass: ['notify-snackbar-fail']
      });
      return;
    }

    this.putRecord('reports', result.data).catch(err => {
      console.log(err);
      this.snackBar.open('Backup entry failed: could not write to browser storage.', 'OK', {
        duration: 4000,
        panelClass: ['notify-snackbar-fail']
      });
    });

  }


  // Resolves true once the report is gone, false if it was not held locally.
  // The not-found branch used to log to the console and settle nothing, so a
  // caller awaiting a delete that found nothing waited for ever.
  async deleteReport(item: any, removehistory: any): Promise<boolean> {
    const data = await this.getkeybyReportID(item.report_id);
    if (!data || data.NotFound === 'NOOK') {
      console.log('no locally report');
      return false;
    }

    // A recovery draft outliving the report it belongs to would be
    // unreachable and undeletable from the UI.
    this.draftService.remove(item.report_id).catch(() => { });

    if (removehistory) {
      // Awaited now that it settles, so the report and its snapshots go
      // together rather than the snapshot sweep racing the caller's refresh.
      await this.removeReporthistory(item.report_id).catch(err => { console.log(err); return 0; });
    }

    await this.deleteRecord('reports', data.key);
    return true;
  }


  // Resolves with the stored report, or false when this id is not held
  // locally. The scan settles as soon as it matches; the `false` is only
  // reached when the walk finishes without one.
  checkifreportexist(report_id: string) {
    return this.scanStore<any>(
      'reports',
      (_key, value, resolve) => {
        if (value?.report_id === report_id) {
          resolve(value);
          return false;
        }
      },
      () => false
    );
  }

  decrypt(pass: string, report_id: string): Promise<any> {
    return this.checkifreportexist(report_id).then(data => {
      if (data) {
        return this.decodeAES(data, pass);
      }
    });
  }



  async decodeAES(data: any, pass: string): Promise<boolean> {
    try {
      // Decrypt
      const plaintext = await this.cryptoUtils.decrypt(data.encrypted_data.toString(), pass);
      const decryptedData = JSON.parse(plaintext);
      if (decryptedData) {
        this.keyVault.set(data.report_id, pass);
      }
      this.updateEncStatus(true);
      this.messageService.sendDecrypted(decryptedData);
      return true;
    } catch (except) {
      console.log('wrong pass');
      return false;
    }
  }

  getstatusencryption(): Observable<any> {
    return this.decryptstatusObs.asObservable();
  }

  updateEncStatus(message: any) {
    this.decryptstatusObs.next(message);
  }

  getchangesStatus(): Observable<any> {
    return this.changesStatus.asObservable();
  }

  updatechangesStatus(message: any) {
    this.changesStatus.next(message);
  }


  // The store's primary key for a report id, as { key, value }, or the
  // { NotFound: 'NOOK' } marker callers test for.
  getkeybyReportID(reportid) {
    return this.scanStore<any>(
      'reports',
      (key, value, resolve) => {
        if (reportid === value?.report_id) {
          resolve({ key, value: value.report_id });
          return false;
        }
      },
      () => ({ 'NotFound': 'NOOK' })
    );
  }


  deletesingleReporthistory(item: any) {
    return new Promise<any>((resolve, reject) => {
      this.getSinglekeybyReporthistoryID(item).then(data => {
        if (data && data.NotFound !== 'NOOK') {
          this.deleteRecord('history', data.key).then(() => resolve(true)).catch(reject);
        } else {
          // The snapshot is already gone. Nothing to do, and the caller still
          // needs its promise settled or the dialog waits forever.
          resolve(false);
        }
      }).catch(reject);
    });
  }

  // The key of one exact snapshot. Snapshots carry no id of their own, so the
  // match is whole-record equality against the one the caller is holding —
  // narrowed by report_id first so the stringify only runs on candidates.
  getSinglekeybyReporthistoryID(report) {
    return this.scanStore<any>(
      'history',
      (key, value, resolve) => {
        if (report.report_id === value?.report_id &&
            JSON.stringify(report) === JSON.stringify(value)) {
          resolve({ key, value: value.report_id });
          return false;
        }
      },
      () => ({ 'NotFound': 'NOOK' })
    );
  }

  // Every snapshot key belonging to one report id. Always an array — an id
  // with no snapshots yields an empty one, which is what the delete loop
  // expects.
  getkeybyReporthistoryID(reportid) {
    const found: { key: any, value: any }[] = [];
    return this.scanStore<any>(
      'history',
      (key, value) => {
        if (reportid === value?.report_id) {
          found.push({ key, value: value.report_id });
        }
      },
      () => found
    );
  }

  // Every snapshot of one report. Used to return a promise that never
  // settled, so `deleteReport`'s `.then()` on it could not fire and a caller
  // had no way to know the history had actually gone.
  async deleteReporthistory(item: any): Promise<number> {
    const keys = await this.getkeybyReporthistoryID(item.report_id);
    if (!Array.isArray(keys)) { return 0; }
    for (const entry of keys) {
      await this.deleteRecord('history', entry.key);
    }
    return keys.length;
  }

  // Same thing addressed by id rather than by a snapshot. The old version
  // looked up every snapshot and then called deleteReporthistory once per
  // snapshot — and each of those deleted *all* of them — so an n-snapshot
  // report did n passes of n deletes. One pass does it, and this one resolves.
  removeReporthistory(report_id: string): Promise<number> {
    return this.deleteReporthistory({ report_id });
  }


  // Append one snapshot. This used to return a promise that never settled and
  // had no transaction error handler at all, so a write that failed — most
  // plausibly QuotaExceededError on a database that is never pruned — stopped
  // history recording silently. It now rejects, and the save path reports it.
  add_report_to_history(value) {
    return this.putRecord('history', value);
  }

  getReportsHistory(reportid) {
    return this.withStore<any>('history', 'readonly', (store, resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result.filter((el: any) => el.report_id === reportid));
      request.onerror = (e) => reject(e);
    });
  }

  updatereportDB(key, value) {
    return this.withStore<any>('reports', 'readwrite', (store, resolve, reject) => {
      const request = store.put(value, key);
      request.onerror = (e) => reject(e);
      // Settled on commit, not on request success: the report is only really
      // saved once the transaction lands.
      return () => resolve('encrypted:ok');
    });
  }

  async prepareupdatereport(data: any, pass: string, reportid: any, reportname: any, reportcreatedate: any, reportorder: any): Promise<any> {
    try {
      // Encrypt
      const ciphertext = await this.cryptoUtils.encrypt(JSON.stringify(data), pass);
      const now: number = Date.now();
      const vulns = data.report_vulns || [];
      const report_stats = {
        total: vulns.length,
        critical: vulns.filter((v: any) => v.severity === 'Critical').length,
        high: vulns.filter((v: any) => v.severity === 'High').length,
        medium: vulns.filter((v: any) => v.severity === 'Medium').length,
        low: vulns.filter((v: any) => v.severity === 'Low').length,
        info: vulns.filter((v: any) => v.severity === 'Info').length,
      };
      /**
       * The cleartext envelope.
       *
       * Report content goes through AES-256-GCM into `encrypted_data`. The fields
       * around it — id, name, both timestamps and the per-severity counts — are
       * stored and transmitted in the CLEAR, on purpose: the 'My reports' list
       * sorts by name, orders by age, filters for criticals and draws the severity
       * bars for reports the user has not unlocked, and no key is loaded at that
       * point. Encrypting them would mean a password prompt per report just to
       * render the list.
       *
       * The consequence is a real disclosure: anyone who can read the IndexedDB
       * profile, a `.vulnr` file (where this envelope is only percent-encoded Base64), an
       * API server, or a history snapshot learns the report's name — often the
       * client's — its dates and its finding counts. Documented for users under
       * 'What is not encrypted' in README.md, SECURITY.md and the in-app FAQ.
       *
       * Do not add report content to this envelope. Anything that belongs to the
       * findings goes inside `encrypted_data`.
       */
      const to_update = {
        report_id: reportid,
        report_name: reportname,
        report_createdate: reportcreatedate,
        report_lastupdate: now,
        report_stats,
        encrypted_data: ciphertext
      };

      // Snapshot the version we are about to write. Fire-and-forget by
      // design — a full history database must not block the save of the
      // report itself — but no longer silent: this rejects now, and the most
      // likely reason is a history store that has grown past the origin's
      // quota, which the user can fix from Settings.
      this.add_report_to_history(to_update).catch(err => {
        console.log('history snapshot failed', err);
        this.snackBar.open(
          'Report saved, but the history snapshot failed. Browser storage may be full — purge old history in Settings.',
          'OK',
          { duration: 8000, panelClass: ['notify-snackbar-fail'] }
        );
      });

      const retu = await this.updatereportDB(reportorder, to_update);
      if (retu === 'encrypted:ok') {
        //execute navbar refresh
        this.sessionsub.removeSessionStorageItem('encrypted:ok');
        return now;
      }
    } catch (except) {
      console.log(except);
    }
  }


  async prepareupdateAPIreport(apiurl: string, apikey: string, data: any, pass: string, reportid: any, reportname: any, reportcreatedate: any): Promise<any> {
    try {
      // Encrypt
      const ciphertext = await this.cryptoUtils.encrypt(JSON.stringify(data), pass);
      const now: number = Date.now();
      const vulns = data.report_vulns || [];
      const report_stats = {
        total: vulns.length,
        critical: vulns.filter((v: any) => v.severity === 'Critical').length,
        high: vulns.filter((v: any) => v.severity === 'High').length,
        medium: vulns.filter((v: any) => v.severity === 'Medium').length,
        low: vulns.filter((v: any) => v.severity === 'Low').length,
        info: vulns.filter((v: any) => v.severity === 'Info').length,
      };
      // Same cleartext envelope as prepareupdatereport() — see the note there.
      // On this path it also means the server operator can read the report
      // name, its dates and its finding counts. API-INTEGRATION.md says so.
      const to_update = {
        report_id: reportid,
        report_name: reportname,
        report_createdate: reportcreatedate,
        report_lastupdate: now,
        report_stats,
        encrypted_data: ciphertext
      };

      const localkey = this.keyVault.getApiVault();
      if (localkey) {
        // tslint:disable-next-line:max-line-length
        const resp = await this.apiService.APISend(apiurl, apikey, 'updatereport', 'reportdata=' + btoa(JSON.stringify(to_update)));
        if (resp.STORAGE === 'NOSPACE') {
          this.snackBar.open('API ERROR: NO SPACE LEFT!', 'OK', {
            duration: 3000,
            panelClass: ['notify-snackbar-fail']
          });
          return 'NOSPACE';
        } else if (resp.REPORT_UPDATE === 'OK') {
          //execute navbar refresh
          this.sessionsub.removeSessionStorageItem('encrypted:ok');
          return now;
        }
      }
    } catch (except) {
      console.log(except);
    }
  }


  downloadEncryptedReport(report_id) {

    this.checkifreportexist(report_id).then(data => {
      if (data) {
        this.preparedownload(data);
      } else {
        this.checkAPIreport(report_id).then(re => {
          this.preparedownload(re);
        });
      }

    });

  }

  preparedownload(data) {
    // `data` is the whole stored envelope, so a .vulnr file carries the
    // cleartext index fields too — btoa() is encoding, not encryption, and the
    // filename below repeats the report name. Only `encrypted_data` inside is
    // protected. See the envelope note on prepareupdatereport().
    const enc = btoa(JSON.stringify(data));
    const blob = new Blob([encodeURIComponent(enc)], { type: 'text/plain' });
    this.utilsService.downloadWithIntegrity(
      blob,
      data.report_name + ' ' + data.report_id + ' (vulnrepo.com).vulnr'
    );
  }

  cloneReportadd(report: any) {
    return this.putRecord('reports', report);
  }

  encryptKEY(key: string, pass: string): Promise<string> {
    return this.cryptoUtils.encrypt(key, pass);
  }

  decryptKEY(key: string, pass: string): Promise<string> {
    return this.cryptoUtils.decrypt(key.toString(), pass);
  }

  saveKEYinDB(key) {
    return this.putRecordAtKey('api', key, 'vulnrepo-api-vault');
  }

  retrieveAPIkey() {
    return this.withStore<any>('api', 'readonly', (store, resolve, reject) => {
      const request = store.get('vulnrepo-api-vault');
      request.onsuccess = () => resolve(request.result);
      request.onerror = (e) => reject(e);
    });
  }

  // ── Existence probes ──────────────────────────────────────────────────────
  // These ask "is this report also on a configured server?" on the app's own
  // initiative — the navbar runs one per held key every time the key vault
  // changes. A local-only report is simply absent there, so a server that
  // answers anything but 404 would otherwise raise "CAN'T CONNECT TO API" over
  // a page that is working fine. They pass silent=true and report absence to
  // their caller instead; user-initiated calls (save, update, remove, connect)
  // keep the snackbar.
  checkAPIreport_single(reportid, url, key) {
    return new Promise<any>((resolve, reject) => {

      this.apiService.APISend(url, key, 'getreport', 'reportid=' + reportid, true).then(resp => {
        if (Array.isArray(resp) && resp.length > 0) {
          console.log('Report exist in API: OK');
          resolve(resp[0]);
        } else {
          // Absent, or the endpoint did not answer — same thing to the caller.
          resolve(false);
        }

      });

    });
  }

  checkAPIreport(reportid) {
    return new Promise<any>((resolve, reject) => {

      const localkey = this.keyVault.getApiVault();
      if (localkey) {

        const vaultobj = JSON.parse(localkey);
        vaultobj.forEach((element) => {
          this.apiService.APISend(element.value, element.apikey, 'getreport', 'reportid=' + reportid, true).then(resp => {
            if (resp) {
              if (resp.length > 0) {
                console.log('Report exist in API: OK');
                resolve(resp[0]);
              }
            }

          });

        });

      } else {
        resolve(false);

      }


    });
  }

  checkAPIreportchanges(reportid) {
    return new Promise<any>((resolve, reject) => {

      const localkey = this.keyVault.getApiVault();
      if (localkey) {

        const vaultobj = JSON.parse(localkey);

        vaultobj.forEach((element) => {
          this.apiService.APISend(element.value, element.apikey, 'getreport', 'reportid=' + reportid, true).then(resp => {
            if (resp) {
              if (resp.length > 0) {
                console.log('Report exist in API changes: OK');
                resolve(resp[0]);
              }
            }
          });

        });

      } else {
        resolve(false);
      }


    });
  }


  searchAPIreport(reportid) {
    return new Promise<any>((resolve, reject) => {

      const localkey = this.keyVault.getApiVault();
      if (localkey) {

        const vaultobj = JSON.parse(localkey);

        vaultobj.forEach((element) => {

          this.apiService.APISend(element.value, element.apikey, 'getreport', 'reportid=' + reportid, true).then(resp => {

            if (resp) {
              if (resp.length > 0) {
                console.log('Report exist in API: OK');
                resolve({ data: resp[0], api: element.value, apikey: element.apikey });
              }
            }

          }).then((resp) => {
            //if (check !== true) {
            //resolve('API_ERROR');
            //}
          });

        });

      }


    });
  }

  saveReportProfileinDB(key) {
    return this.putRecord('profiles', key);
  }

  // Each profile with its store key folded in as `_key`, which is how the
  // settings page addresses one for edit or delete.
  retrieveReportProfile() {
    const arr: any[] = [];
    return this.scanStore<any>(
      'profiles',
      (key, value) => { arr.push(Object.assign({}, { '_key': key }, value)); },
      () => arr
    );
  }

  getkeybyProfileID(keyid) {
    return this.scanStore<any>(
      'profiles',
      (key, value, resolve) => {
        if (key === keyid) {
          resolve({ key, value });
          return false;
        }
      },
      () => ({ 'NotFound': 'NOOK' })
    );
  }

  deleteProfile(item: any) {
    return new Promise<any>((resolve, reject) => {
      this.getkeybyProfileID(item._key).then(data => {
        if (data) {

          if (data.NotFound === 'NOOK') {
            console.log('no locally profile');
          } else {
            this.deleteRecord('profiles', data.key).then(() => resolve(true)).catch(reject);
          }

        }
      });
    });
  }

  updateProfile(newvalue, key) {
    return this.putRecordAtKey('profiles', newvalue, key);
  }

  saveReportTemplateinDB(item) {
    return this.putRecord('templates', item);
  }

  retrieveReportTemplates() {
    const arr: any[] = [];
    return this.scanStore<any>(
      'templates',
      (key, value) => { arr.push(Object.assign({}, { '_key': key }, value)); },
      () => arr
    );
  }

  // `value` here is the template title, not the record — deleteTemplate only
  // needs the key, and the title is what gets logged.
  getkeybyTemplateID(keyid) {
    return this.scanStore<any>(
      'templates',
      (key, value, resolve) => {
        if (key === keyid) {
          resolve({ key, value: value?.title });
          return false;
        }
      },
      () => ({ 'NotFound': 'NOOK' })
    );
  }

  deleteTemplate(item: any) {
    return new Promise<any>((resolve, reject) => {
      this.getkeybyTemplateID(item._key).then(data => {
        if (data) {

          if (data.NotFound === 'NOOK') {
            console.log('no locally template');
          } else {
            this.deleteRecord('templates', data.key).then(() => resolve(true)).catch(reject);
          }

        }
      });
    });
  }


  updateTemplate(newvalue, key) {
    return this.putRecordAtKey('templates', newvalue, key);
  }

  updateAiintegration(newvalue, key) {
    return this.putRecordAtKey('ollama', newvalue, key);
  }


  getAllHistoryEntriesWithKeys(): Promise<{ key: any; entry: any }[]> {
    const arr: { key: any; entry: any }[] = [];
    return this.scanStore<{ key: any; entry: any }[]>(
      'history',
      (key, value) => { arr.push({ key, entry: value }); },
      () => arr
    );
  }

  // Every save event as metadata only — what /home's activity panel counts.
  //
  // A history snapshot is a whole report: report_stats plus the full
  // encrypted_data ciphertext, attachments included. getAll() on this store
  // would therefore hand back every version of every report at once, which is
  // tens of MB on a working database. The cursor still deserializes each
  // record (there is no index to project through), but only the metadata is
  // kept, so what survives this call is a few dozen bytes per save.
  //
  // Returns one entry per save, in store order. The caller windows and buckets
  // them in memory — that is what lets the activity period change without
  // touching IndexedDB again. `cap` is a backstop for a database that was
  // never purged; hitting it loses the oldest-written records, not the newest
  // reports, so the panel degrades to a shorter usable window.
  getHistoryActivity(cap: number = 20000): Promise<HistoryActivityEntry[]> {
    const out: HistoryActivityEntry[] = [];
    return this.scanStore<HistoryActivityEntry[]>(
      'history',
      (_key, val) => {
        const ts = Number(val?.report_lastupdate) || 0;
        // A snapshot with no usable timestamp cannot be placed on a day, and
        // one with no report_id cannot be attributed — both are dropped
        // rather than counted against an arbitrary report or date.
        if (ts > 0 && val?.report_id) {
          const stats = val.report_stats;
          out.push({
            report_id: val.report_id,
            report_name: val.report_name || '',
            ts,
            total: stats?.total || 0,
            critical: stats?.critical || 0,
            high: stats?.high || 0,
            medium: stats?.medium || 0,
            low: stats?.low || 0,
            info: stats?.info || 0
          });
        }
        // Stopping the walk lets the transaction complete normally, which
        // resolves with whatever was gathered up to the cap.
        if (out.length >= cap) { return false; }
      },
      () => out
    );
  }

  deleteHistoryByKey(key: any): Promise<void> {
    return this.deleteRecord('history', key).then(() => undefined);
  }

  async purgeOldHistorySnapshots(keepN: number): Promise<number> {
    const all = await this.getAllHistoryEntriesWithKeys();
    const byReport: Record<string, { key: any; entry: any }[]> = {};
    for (const item of all) {
      const id = item.entry.report_id;
      if (!byReport[id]) byReport[id] = [];
      byReport[id].push(item);
    }
    let deleted = 0;
    for (const items of Object.values(byReport)) {
      items.sort((a, b) => (b.entry.report_lastupdate || 0) - (a.entry.report_lastupdate || 0));
      for (const item of items.slice(keepN)) {
        await this.deleteHistoryByKey(item.key);
        deleted++;
      }
    }
    return deleted;
  }

  getkeybyAiintegration() {
    return this.withStore<any>('ollama', 'readonly', (store, resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = (e) => reject(e);
    });
  }



}
