"""服务层。

* ``workspace``（阶段1 已实现）：项目宿主机双工作区目录树的规划/创建/校验。
* 阶段2 预留：容器调度（``container_runtime``，docker run / docker exec 与
  进程组终止）与 WebSocket 日志流（``exec_stream``），以及对应的
  ``api/routes_sessions.py`` / ``api/routes_ws.py``（会被 ``AuthGateMiddleware``
  自动纳入鉴权范围）。

数据表 ``experiment_sessions`` / ``exec_tasks`` / ``timeline_events`` 已在
``core/models.py`` 中定义完毕，阶段2 只需填充业务逻辑，无需改表。
"""

from __future__ import annotations

__all__ = ["workspace"]
