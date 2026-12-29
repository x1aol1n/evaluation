# 华科评教（local-hust-pj）

dsh-go 手机 App 的原生插件：登录「智慧华中大」，一键完成**华中科技大学智慧课程平台**（<https://smartcourse.hust.edu.cn>）本学期全部学生评教。

## 安装

```sh
git clone https://github.com/x1aol1n/evaluation.git ~/.dsh/dsh-go/plugins/local-hust-pj
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-hust-pj
```

也可以把仓库放到任意目录，用该目录执行 `dsh plugin --profile web add <目录>`。装好后重启一次引擎。

## 用法

安装后如果输入框上方没出现「评教」，到 dsh-go 的「引擎」页重启一次引擎即可。
面板底部会显示版本号；若提示「学号和密码都要填」但你确实填了，请确认版本为 0.1.3 或更高，并重启一次引擎。

1. 在 dsh-go 对话页输入框上方点「评教」，或点输入框的「+」选「评教」。
2. 在面板里输入学号、智慧华中大密码和图形验证码，点「登录」。
   - 学号以 U 开头即可（如 U2025…），插件不限制年份或前缀。
   - 密码只用于这一次登录，不会写入文件；登录态只保存 Cookie。
   - App 的输入框不支持遮挡密码，注意周围环境。
   - 如果提示登录失败，会换一张新验证码，重填再试。
3. 点「检查待评」，核对列出的待评课堂和数量。
4. 点「确认提交全部」。提交成功后不能修改，请确认课堂列表无误再点。
5. 需要停止时点「停止」（当前这项完成后停）。

### 企业微信二次验证

如果智慧华中大提示需要二次验证，登录区下方会展开「企业微信二次验证」：验证码会发到你的企业微信，填入后点「提交验证码」即可，不用重填学号和密码。收不到或验证码过期，就点「重新开始登录」换一张图形验证码重新登录，会再发一条。

插件会保存一个设备 visitorId（`~/.dsh/dsh-go/hust-pj/device.json`，不含账号密码），用于减少以后每次登录都触发二次验证。

## 答题策略

与开源项目 [bigsuperplum/hust-pj](https://github.com/bigsuperplum/hust-pj) 的命令行版一致：

- 单选、多选、下拉：选 `score` 最高/正向程度最高的一档（通常是非常满意）。
- 打分题（`dafen`）：填满分。
- 空白问答题：第一次提交被拒（必答/不能为空/简答）时自动回填「无」重试。
- 量表、矩阵、星级、滑块题型（`q_scale_ul`、`matrix`、`single-slider`、`zs_t_r`、`starLength`）：跳过并在列表里提示手动完成。
- 直接构造问卷表单 POST 到 `saveQuestionnaire`，不渲染页面，不触发页面里的反脚本检测。

## 数据与隐私

- 登录 Cookie：`~/.dsh/dsh-go/hust-pj/session.json`（权限 0600），退出登录会删除。
- 运行日志：`~/.dsh/dsh-go/hust-pj/run.log`（只记结果和错误摘要，不记 Cookie、密码）。
- 卸载：`dsh plugin --profile web remove local-hust-pj`，再删除插件目录和 `~/.dsh/dsh-go/hust-pj`。

## 限制

- 仅适配当前 `smartcourse.hust.edu.cn` 页面/接口；学校升级页面后可能需要调整。
- 账号若触发二次验证，请按面板里的「企业微信二次验证」填写；若仍失败，可在浏览器登录后改用面板里的「用已有 Cookie 登录」。
- 评教结果以学校系统为准；提交后不可修改。
