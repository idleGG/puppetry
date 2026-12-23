import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { util } from '@kit.ArkTS';
import { fileIo, picker } from '@kit.CoreFileKit';
import { preferences } from '@kit.ArkData';

const DEFAULT_URL: string = 'https://un-halt.com/thread/controller.html';
const PREFS_NAME: string = 'puppetry_client';
const KEY_URL: string = 'controller_url';

interface BridgePayload {
  type?: string;
  name?: string;
  mime?: string;
  base64?: string;
  message?: string;
  url?: string;
}

/**
 * 注入脚本（puppetry-bridge.js）通过 window.PuppetryNative.postMessage(json) 调用的对象。
 */
class PuppetryBridge {
  onMessage: (raw: string) => void = () => {
  };

  postMessage(raw: string): void {
    this.onMessage(raw);
  }
}

/**
 * Puppetry HarmonyOS 控制端原生壳。
 *
 * 原生负责：标题栏、加载/重试、设置（控制端 URL）、文件选择、下载落盘、返回键。
 * 内容与协议逻辑复用现有 Web 控制端（在 Web 组件内以同源加载）。
 */
@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
  private bridge: PuppetryBridge = new PuppetryBridge();
  private bridgeScript: string = '';
  private prefs: preferences.Preferences | null = null;

  @State url: string = DEFAULT_URL;
  @State draft: string = DEFAULT_URL;
  @State showSettings: boolean = false;
  @State loading: boolean = true;
  @State errorText: string = '';

  aboutToAppear(): void {
    try {
      this.prefs = preferences.getPreferencesSync(this.ctx, { name: PREFS_NAME });
      const saved = this.prefs.getSync(KEY_URL, DEFAULT_URL) as string;
      this.url = this.normalizeUrl(saved).length > 0 ? saved : DEFAULT_URL;
    } catch (e) {
      this.url = DEFAULT_URL;
    }
    this.draft = this.url;
    this.bridgeScript = this.readBridge();
    this.bridge.onMessage = (raw: string): void => this.onBridgeMessage(raw);
  }

  onBackPress(): boolean {
    if (this.controller.accessBackward()) {
      this.controller.backward();
      return true;
    }
    return false;
  }

  private normalizeUrl(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return trimmed;
    }
    return '';
  }

  private readBridge(): string {
    try {
      const bytes = this.ctx.resourceManager.getRawFileContentSync('puppetry-bridge.js');
      const decoder = util.TextDecoder.create('utf-8');
      return decoder.decodeToString(bytes);
    } catch (e) {
      return '';
    }
  }

  private reload(): void {
    this.errorText = '';
    this.loading = true;
    this.controller.loadUrl(this.url);
  }

  private onBridgeMessage(raw: string): void {
    let payload: BridgePayload = {};
    try {
      payload = JSON.parse(raw) as BridgePayload;
    } catch (e) {
      return;
    }
    if (payload.type === 'saveFile') {
      this.saveDownload(payload);
    } else if (payload.type === 'toast') {
      promptAction.showToast({ message: payload.message ?? '' });
    }
  }

  private safeFileName(name: string): string {
    const cleaned = name.replace(/[\\/:*?"<>|]/g, '_').trim().replace(/^\.+/, '');
    return cleaned.length > 0 ? cleaned.slice(0, 120) : 'download.bin';
  }

  private saveDownload(payload: BridgePayload): void {
    const name = this.safeFileName(payload.name ?? '');
    const b64 = payload.base64 ?? '';
    try {
      const helper = new util.Base64Helper();
      const bytes = helper.decodeSync(b64, util.Type.MIME);
      const dir = this.ctx.filesDir + '/downloads';
      try {
        fileIo.mkdirSync(dir);
      } catch (e) {
        // 目录已存在
      }
      const path = dir + '/' + name;
      const file = fileIo.openSync(path,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(file.fd, bytes.buffer as ArrayBuffer);
      } finally {
        fileIo.closeSync(file);
      }
      promptAction.showToast({ message: '已保存：' + path });
    } catch (e) {
      const err = e as Error;
      promptAction.showToast({ message: '保存失败：' + (err.message ?? '未知错误') });
    }
  }

  private pickFile(event: OnShowFileSelectorEvent): void {
    try {
      const documentPicker = new picker.DocumentViewPicker(this.ctx);
      const options = new picker.DocumentSelectOptions();
      options.maxSelectNumber = 1;
      options.fileSuffixFilters = ['*|*'];
      documentPicker.select(options).then((uris: Array<string>) => {
        event.result.handleFileList(uris);
      }).catch(() => {
        event.result.handleFileList([]);
      });
    } catch (e) {
      event.result.handleFileList([]);
    }
  }

  private saveSettings(): void {
    const normalized = this.normalizeUrl(this.draft);
    if (normalized.length === 0) {
      promptAction.showToast({ message: '地址需为 http:// 或 https:// 开头的完整 URL' });
      return;
    }
    this.url = normalized;
    this.showSettings = false;
    try {
      if (this.prefs !== null) {
        this.prefs.putSync(KEY_URL, normalized);
        this.prefs.flush();
      }
    } catch (e) {
      // 忽略持久化失败
    }
    this.controller.loadUrl(normalized);
  }

  private clearLocalData(): void {
    const js = "try{localStorage.clear()}catch(e){};" +
      "try{if(window.indexedDB&&indexedDB.databases){indexedDB.databases().then(function(d){" +
      "d.forEach(function(x){if(x.name){indexedDB.deleteDatabase(x.name)}})})}}catch(e){}";
    try {
      this.controller.runJavaScript(js);
      this.controller.removeCache(true);
      webview.WebStorage.deleteAllData();
    } catch (e) {
      // 忽略
    }
    this.showSettings = false;
    promptAction.showToast({ message: '本地数据已清除' });
    this.reload();
  }

  @Builder
  settingsPanel() {
    Column() {
      Column() {
        Text('设置').fontSize(20).fontWeight(FontWeight.Bold)
        Text('控制端页面地址').fontSize(13).fontColor('#6A6A6A').margin({ top: 16 }).width('100%')
        TextInput({ text: this.draft, placeholder: DEFAULT_URL })
          .onChange((value: string) => {
            this.draft = value;
          })
          .margin({ top: 6 })
        Text('默认指向 un-halt.com 的 Web 控制端；本机联调可填局域网地址（需允许 HTTP）。')
          .fontSize(12).fontColor('#6A6A6A').margin({ top: 8 }).width('100%')
        Row() {
          Button('取消')
            .onClick(() => {
              this.showSettings = false;
            })
            .layoutWeight(1)
          Button('保存')
            .onClick(() => this.saveSettings())
            .layoutWeight(1)
            .margin({ left: 10 })
        }
        .width('100%')
        .margin({ top: 20 })

        Button('清除本地数据')
          .onClick(() => this.clearLocalData())
          .margin({ top: 10 })
          .width('100%')
      }
      .padding(22)
      .backgroundColor(Color.White)
      .borderRadius(16)
      .width('88%')
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor('rgba(0,0,0,0.45)')
  }

  build() {
    Stack() {
      Column() {
        Row() {
          Text('Puppetry')
            .fontColor(Color.White)
            .fontSize(19)
            .fontWeight(FontWeight.Bold)
          Blank()
          Button('刷新')
            .fontColor(Color.White)
            .backgroundColor(Color.Transparent)
            .onClick(() => this.reload())
          Button('设置')
            .fontColor(Color.White)
            .backgroundColor(Color.Transparent)
            .onClick(() => {
              this.draft = this.url;
              this.showSettings = true;
            })
        }
        .width('100%')
        .height(52)
        .padding({ left: 16, right: 4 })
        .backgroundColor('#154AA5')

        Stack({ alignContent: Alignment.Top }) {
          Web({ src: this.url, controller: this.controller })
            .width('100%')
            .height('100%')
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .fileAccess(true)
            .onPageBegin(() => {
              this.loading = true;
              this.errorText = '';
            })
            .onPageEnd(() => {
              this.loading = false;
              if (this.bridgeScript.length > 0) {
                this.controller.runJavaScript(this.bridgeScript);
              }
            })
            .onErrorReceive((event) => {
              this.loading = false;
              if (event) {
                this.errorText = '无法加载控制端页面：' + (event.error.getErrorInfo() ?? '');
              }
            })
            .onShowFileSelector((event) => {
              this.pickFile(event);
              return true;
            })
            .javaScriptProxy({
              object: this.bridge,
              name: 'PuppetryNative',
              methodList: ['postMessage'],
              controller: this.controller
            })

          if (this.loading) {
            LoadingProgress().width(28).height(28).margin({ top: 18 })
          }

          if (this.errorText.length > 0) {
            Column() {
              Text(this.errorText)
                .fontSize(14)
                .fontColor('#6A6A6A')
                .textAlign(TextAlign.Center)
              Button('重试')
                .margin({ top: 14 })
                .onClick(() => this.reload())
            }
            .width('100%')
            .height('100%')
            .justifyContent(FlexAlign.Center)
            .backgroundColor('#EFEFEF')
          }
        }
        .width('100%')
        .layoutWeight(1)
      }
      .width('100%')
      .height('100%')
      .backgroundColor('#EFEFEF')

      if (this.showSettings) {
        this.settingsPanel()
      }
    }
    .width('100%')
    .height('100%')
  }
}
