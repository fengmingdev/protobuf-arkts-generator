set PATH=%PATH%;E:\projects\union\git.anvei.com\protos\bvpub\protoc-3.14.0-win64\bin

protoc --js_out=library=pblibs,binary:./js *.proto