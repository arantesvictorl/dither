# As Command Line Tools trazem o framework Swift Testing fora do caminho padrão de
# busca; com o Xcode instalado nada disto é necessário.
CLT := /Library/Developer/CommandLineTools/Library/Developer
TEST_FLAGS := $(if $(wildcard $(CLT)/Frameworks/Testing.framework),-Xswiftc -F -Xswiftc $(CLT)/Frameworks -Xlinker -F -Xlinker $(CLT)/Frameworks -Xlinker -rpath -Xlinker $(CLT)/Frameworks -Xlinker -rpath -Xlinker $(CLT)/usr/lib,)

.PHONY: app install run test clean

app:
	./scripts/build-app.sh

install: app
	rm -rf "/Applications/MeetWhisper.app"
	cp -R build/MeetWhisper.app "/Applications/MeetWhisper.app"

run: app
	open build/MeetWhisper.app

test:
	swift test $(TEST_FLAGS)

clean:
	rm -rf .build build
