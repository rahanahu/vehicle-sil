import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Finding } from '@vehicle-sil/gui-client';
import { FindingsList } from './findings-list';

function finding(severity: string, code: string): Finding {
  return {
    severity,
    code,
    file: 'simulation.yaml',
    line: null,
    participant: null,
    network: null,
    message: `${code}: what is wrong and how to fix it`,
    detail: null,
  };
}

@Component({
  imports: [FindingsList],
  template: `<app-findings-list [findings]="findings()" />`,
})
class Host {
  readonly findings = signal<readonly Finding[]>([]);
}

describe('FindingsList', () => {
  let fixture: ComponentFixture<Host>;

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
  });

  it('shows a code it does not know by its severity, and an unknown severity as an error', async () => {
    // 画面は code ごとの決まりを持たない: ランチャーに新しい所見が増えても、重さで並べて、そのまま出す
    fixture.componentInstance.findings.set([
      finding('note', 'registry-on-network'),
      finding('warning', 'connection-not-closed'),
      finding('severe', 'from-a-newer-launcher'),
      finding('error', 'describe-unknown-value'),
    ]);
    await fixture.whenStable();
    const items = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="finding"]'),
    ];
    expect(
      items.map((item) => [
        item.getAttribute('data-severity'),
        item.querySelector('.code')?.textContent,
        item.querySelector('.severity')?.textContent?.trim(),
      ]),
    ).toEqual([
      ['0', 'from-a-newer-launcher', '✕ 誤り'],
      ['0', 'describe-unknown-value', '✕ 誤り'],
      ['1', 'connection-not-closed', '! 警告'],
      ['2', 'registry-on-network', 'i 注記'],
    ]);
    expect(items[2].querySelector('.message')?.textContent).toBe(
      'connection-not-closed: what is wrong and how to fix it',
    );
  });

  it('renders connect-failed remediation commands in wrappable code blocks and rewrites CLI wording', async () => {
    fixture.componentInstance.findings.set([
      {
        severity: 'error',
        code: 'connect-failed',
        file: 'simulation.yaml',
        line: 12,
        participant: 'bridge.ETH_EXT',
        network: 'ETH_EXT',
        message:
          "cannot open a packet socket on 'eth0': EPERM. A network interface needs CAP_NET_RAW: run 'sudo setcap cap_net_raw+ep /very/long/path/to/vehicle_sil_ethernet_bridge' once, or run as root.",
        detail: null,
      },
      {
        severity: 'error',
        code: 'participant-failed',
        file: null,
        line: null,
        participant: 'Engine',
        network: null,
        message: "participant 'Engine' failed: the lines [Engine] above show what it wrote",
        detail: null,
      },
    ]);
    await fixture.whenStable();

    const cmd = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(
      '[data-testid="finding-remediation"]',
    );
    expect(cmd).not.toBeNull();
    expect(cmd!.textContent).toBe(
      'sudo setcap cap_net_raw+ep /very/long/path/to/vehicle_sil_ethernet_bridge',
    );
    const style = getComputedStyle(cmd!);
    expect(style.whiteSpace).toBe('pre-wrap');
    expect(style.overflowWrap).toBe('anywhere');
    expect(style.textOverflow).not.toBe('ellipsis');

    const messageEls = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="finding"] .message',
      ),
    ];
    const messages = messageEls.map((el) => el.textContent);
    expect(messages[1]).toContain('check the Logs tab for [Engine] output');
    expect(messages[1]).not.toContain('the lines [Engine] above');
    expect(messageEls.every((el) => el.getAttribute('lang') === 'en')).toBe(true);
  });
});
