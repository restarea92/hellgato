#pragma once

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QFile>
#include <QFileInfo>

inline bool isVerifiedStreamDeckBuild() {
    static const bool verified = [] {
        const auto path = QCoreApplication::applicationFilePath();
        if (QFileInfo(path).fileName().compare(QStringLiteral("StreamDeck.exe"), Qt::CaseInsensitive) != 0) return false;
        QFile host(path);
        QCryptographicHash hash(QCryptographicHash::Sha256);
        return host.open(QIODevice::ReadOnly) && hash.addData(&host) && hash.result().toHex() ==
            "2963df27b13f97e5736e3f931348d89d2f693109f3cb9dc3c9899300e35ea9e3";
    }();
    return verified;
}
