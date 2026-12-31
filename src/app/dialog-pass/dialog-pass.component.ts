import { Component, OnInit, ChangeDetectionStrategy } from '@angular/core';
import { Inject } from '@angular/core';
import { MatDialogRef, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { Router } from '@angular/router';
import { IndexeddbService } from '../indexeddb.service';
import { UntypedFormControl, UntypedFormGroup } from '@angular/forms';

@Component({
  standalone: false,
  //imports: [],
  selector: 'app-dialog-pass',
  templateUrl: './dialog-pass.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./dialog-pass.component.scss']
})
export class DialogPassComponent implements OnInit {
  hide = true;
  msg = '';
  capsLock = false;
  insertpass = new UntypedFormControl('');
  form = new UntypedFormGroup({ insertpass: this.insertpass });
  // @ts-ignore
  constructor(@Inject(MAT_DIALOG_DATA) public data, public router: Router, private indexeddbService: IndexeddbService,
    public dialogRef: MatDialogRef<DialogPassComponent>) {
    }

  cancel(): void {
    this.dialogRef.close();
    // Only the initial unlock bounces out to the report list. The re-auth flow
    // (report.component requireKey) opens this same dialog over an already-open
    // report and resolves null itself — navigating there would abandon the
    // report, and the unsaved changes requireKey just snapshotted, on a cancel.
    if (this.data?.navigateOnCancel !== false) {
      this.router.navigate(['/my-reports']);
    }
  }
  ngOnInit() {
    // Drop the error as soon as the user starts correcting the key, rather than
    // leaving the red state and "incorrect" message up until the next submit.
    this.insertpass.valueChanges.subscribe(() => {
      if (this.insertpass.errors) {
        this.insertpass.setErrors(null);
      }
    });
  }

  // Caps Lock is worth calling out for a long, case-sensitive key typed blind:
  // the alternative is a wrong-key round trip that costs a full derivation.
  onKey(event: KeyboardEvent) {
    if (typeof event.getModifierState === 'function') {
      this.capsLock = event.getModifierState('CapsLock');
    }
  }

  submit() {
    const pass = this.insertpass.value;
    // An empty key would burn a 600k-iteration derivation only to fail.
    if (this.msg !== '' || !pass) {
      return;
    }
    this.decrypt(pass, this.data.report_id);
  }

  private decrypt(pass: string, report_id: string) {
    this.msg = 'Deriving key, please wait...';

    // decrypt() resolves true (key accepted), false (key rejected) or undefined
    // (this report id is not held locally). The three must stay apart: treating
    // false as "not found" falls through to decodeAES and pays a second 600k
    // -iteration derivation for every wrong key.
    this.indexeddbService.decrypt(pass, report_id).then(returned => {
      if (returned === true) {
        this.insertpass.setErrors(null);
        this.dialogRef.close({ data: pass });
        return;
      }

      if (returned === false) {
        this.fail('incorrect');
        return;
      }

      // Not stored locally — fall back to the record handed in via MAT_DIALOG_DATA.
      this.indexeddbService.decodeAES(this.data, pass).then(result => {
        if (result) {
          this.insertpass.setErrors(null);
          this.dialogRef.close({ data: pass });
        } else {
          this.fail('incorrect');
        }
      }).catch(() => {
        this.fail('incorrect');
      });

    }).catch(() => {
      // A failed store read is not a wrong key, and must still clear msg —
      // otherwise the progress bar spins forever behind a disabled button.
      this.fail('storage');
    });

  }

  private fail(kind: 'incorrect' | 'storage') {
    this.msg = '';
    this.insertpass.setErrors({ [kind]: true });
  }

}
