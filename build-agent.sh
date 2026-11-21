#!/bin/bash
set -e

# Paths
AGENT_DIR="/workspace/agent"
COOJA_LIB_DIR="/workspace/contiki-ng/tools/cooja/lib"

# Step 1: Build fat jar with Docker-installed Gradle
echo "[INFO] Building RL Agent fat jar..."
cd "$AGENT_DIR"
gradle clean shadowJar

# Step 2: Locate jar
JAR="$AGENT_DIR/build/libs/rl-agent-all.jar"
if [ ! -f "$JAR" ]; then
  echo "[ERROR] Fat jar not found at $JAR"
  exit 1
fi

# Step 3: Copy to COOJA lib (unpacked mode)
echo "[INFO] Copying jar to $COOJA_LIB_DIR..."
cp "$JAR" "$COOJA_LIB_DIR/rl-agent-all.jar"

# Record which commit the jar was built from (and whether agent/ had local changes)
COMMIT=$(git -C /workspace rev-parse HEAD 2>/dev/null || echo unknown)
DIRTY=$(git -C /workspace status --porcelain -- agent 2>/dev/null | head -1)
echo "$COMMIT${DIRTY:+ (agent/ modified)}" > "$COOJA_LIB_DIR/rl-agent-all.jar.built-from-commit"

# Step 4: Confirm
echo "[SUCCESS] RL Agent jar built and placed at:"
ls -lh "$COOJA_LIB_DIR/rl-agent-all.jar"
echo "[INFO] Built from: $(cat "$COOJA_LIB_DIR/rl-agent-all.jar.built-from-commit")"
