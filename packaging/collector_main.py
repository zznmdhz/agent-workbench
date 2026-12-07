from collector_runtime import main
import sys
try:
    sys.exit(main())
except Exception as exc:
    print("Collector failed: " + type(exc).__name__, file=sys.stderr)
    sys.exit(1)
