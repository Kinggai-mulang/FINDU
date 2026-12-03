# FINDU 0.11.11

- 根治 Linux / 虚拟机 / 无 WebGL 环境下首页 3D 地球无法加载的问题：为 3D 昼夜地球新增完整 2D Canvas 正射投影兜底渲染器（包含深空星空、大气光晕、3D 海洋昼夜光照、经纬网、真实大陆轮廓与海岸线及金色晨昏线），当 WebGL 不可用、着色器或纹理初始化失败、或运行中发生 `webglcontextlost` 时自动无缝切换。
- 加固 WebGL 兼容性：片元着色器改用 `#ifdef GL_FRAGMENT_PRECISION_HIGH` 兼容低精度 OpenGL ES / Mesa 驱动，并在 `texImage2D` 后检查错误；彻底修复同一 Canvas 从 WebGL 退回 2D 导致全黑的问题。

完整解压后运行 `FINDU.exe`（Linux 运行 `./FINDU`）。验证记录见同包 `VALIDATION-0.11.11.md`。
