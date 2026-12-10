# ofdrw-viewer-ui 阅读器演示站

`ofdrw-viewer-ui` 的静态演示站，部署在 GitHub Pages 上，访问链接：

**<https://ofdrw.github.io/ofdrw-viewer/>**

## iframe 集成（零代码，成本最低）

从 [GitHub Releases](https://github.com/ofdrw/ofdrw-viewer/releases/latest) 下载 `ofdrw-viewer-ui-demo-<version>.zip`，
解压后作为**站点根目录**自托管（推荐独立子域，如 `https://viewer.example.com/`），再嵌入 `<iframe>` 即可：

```html
<iframe
  src="https://viewer.example.com/?dock=off&file=/docs/demo.ofd"
  title="OFD 阅读器"
  style="width: 100%; height: 640px; border: 0"
  loading="lazy"
  allow="fullscreen"
></iframe>
```

- `?dock=off` 隐藏演示站底部控件；`?file=` 为文档地址，相对路径按阅读器页面解析，可用本站路径或完整 URL；`?base64=`、`?fonts=` 见下方参数说明。
- 静态包按根路径构建，子路径部署需用 `BASE_PATH=/ofd-viewer/ pnpm -C demo build` 重新构建；文档跨域时需对方允许 CORS。


## 在线演示与地址参数

页面只使用 `<ofd-viewer>` Web Component，支持打开本地 `.ofd` 文件、内置样例、主题、语言与字体档位切换，并在状态栏显示 UI / engine / crypto 版本号。所有文档都在浏览器本地解析与渲染，不会上传。

站点不再自己解析文档 URL：直接用 UI 的查询参数预览能力。

- `?file=`：完整 http(s) URL，或相对当前页面的路径（如 `?file=samples/doc1File.ofd`）；相对路径由 UI 按页面地址解析，站点部署在子路径时也无需改代码（但构建时仍需注入 `BASE_PATH`，见 [构建产物](#构建产物)）。
- `?base64=`：纯 Base64 或 `data:application/ofd;base64,...` 形式的内联文档。
- 两者同时存在时 `file` 优先；切换示例或本地文件时，站点会把 `?file=` 同步到地址栏，便于复制分享。

示例：

```text
https://ofdrw.github.io/ofdrw-viewer/?file=samples/doc1File.ofd
https://ofdrw.github.io/ofdrw-viewer/?file=https%3A%2F%2Fexample.com%2Fdemo.ofd
```

本目录是独立的 pnpm workspace 包 `@ofdrw/ofdrw-viewer-demo`，不属于 UI 包：它直接引用
`packages/ofdrw-viewer-ui/src` 源码构建，不经过 UI 包的 `dist`。

## 底部演示控件

页面底部的悬浮控件（打开本地 OFD、示例、主题、语言、版本号、GitHub）**常显**在视口底部
中央的固定位置，由地址参数 `dock` 控制，**默认值为 `on`**：

| 取值 | 行为 |
| --- | --- |
| 不传参数 / `?dock=on` | 一直显示在底部，不自动隐藏 |
| `?dock=off` | 彻底隐藏，仅保留阅读器内置工具栏（适合嵌入 iframe、截图、只读分享） |

其它说明：

- `dock` 取值不区分大小写，`1`/`true` 等同 `on`，`0`/`false`/`hidden`/`none` 等同 `off`，无法识别的值按默认 `on` 处理；
- 每次打开页面都重新按当前参数判断，不做记忆；切换示例或文件不会改变 `dock` 参数；
- 状态提示（toast）不受该参数影响。

```text
https://ofdrw.github.io/ofdrw-viewer/?dock=off&file=samples/doc1File.ofd
```

## 内置中文字体（纯本地，不依赖 CDN）

OFD 文档普遍只声明 `FontName="宋体"`/`"黑体"` 而不内嵌字体，演示站通过 UI 的 `fonts` 选项
自带两份**随站点分发**的子集字体，断网、内网或任何 CDN 不可达的环境下都能显示中文：

| 字体 | 文件 | 体积 | 覆盖声明 | 授权 |
| --- | --- | --- | --- | --- |
| 思源宋体（Noto Serif CJK SC） | `public/fonts/source-han-serif-sc.woff2` | 11 098 716 B（约 10.6 MiB） | 宋体 / SimSun / 仿宋 / 楷体等衬线声明 | SIL Open Font License 1.1 |
| 思源黑体（Noto Sans CJK SC） | `public/fonts/source-han-sans-sc.woff2` | 7 817 104 B（约 7.5 MiB） | 黑体 / SimHei / 微软雅黑等无衬线声明 | SIL Open Font License 1.1 |

来源、子集范围（仅 CJK 基本区 `U+4E00–9FFF` + 标点/全角/基本拉丁/常用符号）与重新生成命令见
[`demo/public/fonts/NOTICE.md`](./public/fonts/NOTICE.md)。构建时 `public/` 原样复制到
`demo-dist/fonts/`；字体不进入任何 npm 包。

### 档位与加载优先级

| 档位 | 配置 | 说明 |
| --- | --- | --- |
| `auto`（默认） | 见下 | 仅本地双字体 |
| `off` | `fonts: undefined` | 不加载任何字体，用于对比缺字现象 |

`demo/main.ts` 的 `DEMO_FONTS`：

- `default`：本地 `source-han-serif-sc.woff2`（唯一来源）；
- `supplementary`：本地 `source-han-sans-sc.woff2`（唯一来源）；
- 两份字体都同时覆盖基本拉丁与常用标点，因此不需要额外的西文补字来源，也不回落到任何 CDN；
- `aliases`：追加两组别名——
  衬线组 `宋体/simsun/nsimsun/新宋体/notoserifcjksc/notoserifsc/sourcehanserifsc/思源宋体`，
  无衬线组 `黑体/simhei/heiti/微软雅黑/microsoftyahei/notosanscjksc/notosanssc/sourcehansanssc/思源黑体`。
  UI 的 `fonts.aliases` 是「引擎内置组 + 追加」语义，不会丢内置的仿宋/楷体等映射。

本地路径用 `import.meta.env.BASE_URL` 拼接（`demoAsset()`），部署到 GitHub Pages 子路径
（`BASE_PATH=/ofdrw-viewer/`）时仍能取到 `fonts/...`。

**降级**：本地文件 404 或读取失败只产生一次 `W_FONT_MISSING`（状态栏提示、控制台
`[ofd-viewer] warning W_FONT_MISSING ...`）；文档仍可打开，缺字体的文字对象被跳过。
由于不再配置 CDN 回落，此时中文将无法显示——这是「纯本地、可离线」的取舍。

切换档位会重建 `<ofd-viewer>` 并按新档位重新打开当前文档；地址参数 `?fonts=off` 可把初始档位设为 `off`。

### 替换与裁剪

- 只需要一种字体：删除对应 `.woff2` 并去掉 `DEMO_FONTS` 中的条目（缺失文件只产生 warning）。
- 需要更小体积：缩小 `scripts/build-demo-fonts.py` 的 `SUBSET_UNICODES`（例如只保留应用常用字），
  重新生成后同步 `NOTICE.md` 与 `demo/test/demo-fonts.test.ts` 中的体积断言。
- 重新生成：`python3 -m venv .venv-fonts && .venv-fonts/bin/pip install "fonttools[woff]" brotli`，
  然后 `FONTSUBSET=.venv-fonts/bin/pyftsubset python3 scripts/build-demo-fonts.py`。

### 核验样本

`ofd_pdf_match/拿来主义_page6.ofd`：`PublicRes.xml` 只声明 `FontName="宋体"`、**没有 `FontFile`**。
字体档位 `off` 时两页必然整页空白（控制台 `W_FONT_MISSING`）；`auto` 时由本地思源宋体渲染正文。
黑体场景可用把 TextObject 字体改成黑体、删除内嵌字体的样本验证（本仓库任务记录中使用了以
`透明度文字.ofd` 为底的临时样本，不入库）。

样本不复制进 `demo/public/samples`（避免站点体积），只用于本地核验。开发服务器已把仓库根目录加入
`server.fs.allow`，可直接打开：

```text
http://127.0.0.1:5183/?file=/@fs/<仓库绝对路径>/ofd_pdf_match/拿来主义_page6.ofd
```

## 本地开发

演示站直接引用 UI 源码，而源码依赖 engine/crypto 的 `dist`，因此首次运行前需要按拓扑顺序构建依赖包：

```bash
# 在仓库根目录
pnpm install
pnpm --filter @ofdrw/ofdrw-viewer-engine build
pnpm --filter @ofdrw/ofdrw-viewer-crypto build
pnpm --filter @ofdrw/ofdrw-viewer-ui build

pnpm -C demo dev
```

打开 <http://127.0.0.1:5183/> 即可。修改 `demo/` 或 `packages/ofdrw-viewer-ui/src/` 下的代码会热更新。

## 构建产物

```bash
pnpm -C demo build
```

产物输出到仓库根目录 `demo-dist/`（已在 `.gitignore` 中忽略），可直接交给任意静态服务器托管：

```bash
python3 -m http.server 8080 -d demo-dist
```

> `vite preview` 会对 Range 请求的响应一并压缩，导致浏览器打开 `.ofd` 时报
> `ERR_CONTENT_DECODING_FAILED`；预览构建产物请使用静态服务器，开发调试用 `pnpm -C demo dev`。

部署到子路径时需要注入 `BASE_PATH`，例如 GitHub Pages 项目站点：

```bash
BASE_PATH=/ofdrw-viewer/ pnpm -C demo build
```

## 目录结构

```
demo/
├── index.html        # 页面骨架：阅读器、底部演示控件与状态提示
├── main.ts           # 交互逻辑：打开文件/样例、主题/语言、版本与 dock 开关
├── style.css         # 页面外壳样式（不覆盖阅读器内部样式）
├── vite.config.ts    # base、端口与构建输出
├── vite-env.d.ts     # Vite 环境类型
├── package.json      # 独立 workspace 包与本地脚本
└── public/
    ├── .nojekyll     # 兼容非 Actions 的传统 Pages 部署
    ├── fonts/        # 本地兜底字体（思源宋体 + 思源黑体子集）与 NOTICE.md
    └── samples/      # 内置示例 OFD
```