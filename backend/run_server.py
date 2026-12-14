from __future__ import annotations

import argparse
import sys
from pathlib import Path

import uvicorn

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import create_app


def main() -> None:
    parser = argparse.ArgumentParser(description="启动 CE 传导骚扰模拟预扫 FastAPI 服务")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1）")
    parser.add_argument("--port", type=int, default=8765, help="监听端口（默认 8765）")
    parser.add_argument("--dist-dir", default=None, help="前端构建产物目录（默认自动检测 ../dist）")
    parser.add_argument("--db-path", default=None, help="独立 SQLite 模拟记录库路径")
    parser.add_argument("--simulation", action="store_true", help="开发验证模式，需要独立 --db-path")
    args = parser.parse_args()
    if args.simulation and not args.db_path:
        parser.error("--simulation requires a separate --db-path")

    dist_path = Path(args.dist_dir) if args.dist_dir else None
    db_path = Path(args.db_path) if args.db_path else None
    app = create_app(dist_dir=dist_path, db_path=db_path, simulation_enabled=args.simulation)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
