FROM eclipse-temurin:17-jdk-jammy
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl unzip zip nodejs python3 && rm -rf /var/lib/apt/lists/*
ENV ANDROID_HOME=/opt/android-sdk
RUN mkdir -p $ANDROID_HOME/cmdline-tools && cd /tmp && \
    curl -sL -o tools.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip && \
    unzip -q tools.zip && mv cmdline-tools $ANDROID_HOME/cmdline-tools/latest && rm tools.zip && \
    yes | $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager --licenses >/dev/null 2>&1; \
    $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager \
      "build-tools;34.0.0" "platforms;android-33" >/dev/null && \
    rm -rf $ANDROID_HOME/cmdline-tools
WORKDIR /app
COPY server.js package.json ./
EXPOSE 3000
CMD ["node", "server.js"]
