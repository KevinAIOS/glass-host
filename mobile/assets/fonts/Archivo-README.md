# 字体

## Archivo（数字和拉丁字）

- 来源：Google Fonts `ofl/archivo`（上游 https://github.com/Omnibus-Type/Archivo），SIL Open Font License 1.1，可商用。授权原文见 `Archivo-OFL.txt`
- 这里放的是三个字重的静态实例（400 / 500 / 600），从可变字体 `Archivo[wdth,wght].ttf` 取 `wdth=100` 生成，并且只保留拉丁、数字和标点（233 个字形），三个文件一共 98 KB
- 重新生成：`python3 ../../lanes/e-tools/fonts/build-archivo.py`

## 中文

中文不打包字体：正文用系统黑体（iOS 苹方、安卓 Noto Sans CJK 就是思源黑体），Reader 的大标题用系统宋体（iOS Songti SC、安卓 serif 就是思源宋体 Noto Serif CJK）。
对比结果和取舍见 `lanes/E-决策记录.md` 和 `lanes/E-交付报告.md`。
