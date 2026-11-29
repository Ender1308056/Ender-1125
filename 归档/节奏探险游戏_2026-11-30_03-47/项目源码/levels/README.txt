关卡 JSON 文件夹
================

把地图编辑器「导出关卡 JSON」得到的 .json 文件放进这个文件夹，
然后在游戏页面点击顶部「加载关卡 JSON」按钮即可读取。

两种方式：
1) 推荐：用本地服务器 / 预览面板打开游戏。
   游戏会读取本文件夹的 manifest.json 清单，自动加载清单里列出的关卡；
   新增关卡时，把文件名加进 manifest.json 的 "levels" 数组即可。

2) 直接双击 index.html 打开（file://）时，浏览器禁止网页读取本地文件，
   点「加载关卡 JSON」会弹出文件夹选择器，请选中本 levels 文件夹，
   游戏会读取其中所有 .json 文件。

关卡 JSON 格式（地图编辑器导出的格式）：
{
  "name": "关卡名",
  "cols": 16, "rows": 16,
  "walls": [[x,y], ...],
  "breakableCells": [[x,y], ...],
  "chestCells": [[x,y], ...],
  "enemySpawnCells": [[x,y], ...],
  "startCell": [x,y],
  "exitCell": [x,y]
}

说明：
- 同名关卡会覆盖更新，不会重复出现。
- 也可放入「备份关卡库」导出的整库文件（含 levels 数组的 JSON），会批量导入。
- manifest.json 里的文件名相对于本文件夹。
